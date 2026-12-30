// Control panel entry point.
//
// The Craft 6 control panel is an Inertia single-page app. This script watches the page, and on the
// edit page of an element with a room (a shared draft, a live entry, an asset, a user account) it binds
// the form and every CKEditor field to one Yjs document. The transport syncs that document with the
// other members of the room.
//
// Seeding: a binding fills an empty Yjs field from its editor. If two clients did that, the field
// content would be there twice. So only the seed fills the empty fields at the join, and the leader of
// a scope fills a field that appears later. Other clients keep an empty field read-only until its
// content arrives or they may fill it (waitForContent below, mayFill in awareness.js).

import * as Y from 'yjs';
import { bind } from './binding.js';
import { connect, DEBUG, hasState } from './transport.js';
import { createAwareness } from './awareness.js';
import { clearNotices, createPresenceUi, inPresenceUi, showAuthors, showCarets, showNotice } from './presence-ui.js';
import { createFollow, showPlace } from './follow.js';
import { createAuthorship, NO_AUTHORSHIP } from './authorship.js';
import { editorAuthors } from './editor-authors.js';
import { anchoredComments } from './comments.js';
import { preferenceOption } from './preferences.js';
import { bindUndo } from './undo.js';
import { bindForm } from './fields.js';
import { waitToFill } from './fill.js';
import { loadConfig, postJson } from './channels.js';
import { t } from './i18n.js';
import { fieldRegistry, onRegistryChange } from './registry.js';
import { needsScan } from './overlays.js';
import { postFixOptions, scopeWait } from './editor-options.js';
import { editPageProps, inertiaPage, sameOriginUrl } from './page.js';
import { watchIdle } from './idle.js';
import { createClosedRooms } from './closed-rooms.js';
import { fieldKey, protectionOf } from './policy.js';
import { boxOf, keyOf, labelOf, PAGE_SCOPE, slideoutScope } from './renderers.js';
import { outsidePaths } from './outside.js';
import { createEndedClaims } from './locks.js';
import { markSaves } from './save-mark.js';

const EDITABLE = '.ck-editor__editable';
const ORIGIN = { source: 'craft-multiplayer' };
// The origin of the CKEditor bindings' writes that are not the user's edits (binding.js): the fill of an
// empty field, post-fixes, setData, new entry IDs. They have no author.
const SYSTEM_ORIGIN = { system: ORIGIN };
const LOCK = 'craft-multiplayer';
const PROTECTED_LOCK = 'craft-multiplayer-protected';
const SLIDEOUT = '.slideout-panel';
// The CKEditor 5 major version that the binding is tested with (craftcms/ckeditor 6 ships 48.x).
// CKEditor is optional: without it, the page has no editables and nothing here runs.
const TESTED_CKEDITOR_MAJOR = 48;
let ckeditorChecked = false;

let session = null;
// The rooms that scan() does not join (closed-rooms.js): an applied draft, and the room where live
// editing stopped.
const closedRooms = createClosedRooms();
// An idle tab that joins again holds its forms inert at most this long. A room that does not answer in
// this time (the WebSocket does not connect, the relay fails) counts as ended. The time does not end
// while parts of the room's state arrive: a large state under a rate limit takes longer.
const REJOIN_LIMIT = 15000;
// The form of a closed room, made inert: its draft does not exist any more, so edits would go nowhere.
let closedForm = null;

/**
 * Returns the co-editing context of an edit page, or null when the page cannot be co-edited. `kinds`
 * is the server's table of room kinds (Rooms::kinds(), from the config):
 *
 * - A shared draft (a `shared` kind): the room of the draft. All members autosave into the same draft.
 * - A canonical element with provisional drafts (a live entry), also when the page shows the user's own
 *   provisional draft of it: the room of the element. Each member autosaves into a provisional draft of
 *   their own, with the same merged content, and "Save" stores it.
 * - Another canonical element (an asset, a user account): the room of the element. These have no
 *   drafts and no autosave: "Save" stores everyone's changes.
 * - Revisions, read-only pages and element types without a kind: no room.
 */
function pageContext(p, kinds) {
    const shared = Boolean(p.draftId && !p.isProvisionalDraft);
    const kind = kinds.find((k) => k.type === p.elementType && k.shared === shared);
    // A draft of an element whose room has no drafts.
    if (!kind || (p.draftId && !kind.shared && !kind.provisional)) return null;
    const siteId = kind.site ?? p.siteId;
    return {
        kind: kind.name,
        drafts: kind.shared || kind.provisional,
        room: `multiplayer.${kind.name}.${shared ? p.draftId : p.canonicalId}.${siteId}`,
        // The owner IDs of the page's nested elements: the element on the page and its canonical element.
        owners: [...new Set([p.elementId, p.canonicalId].filter(Boolean).map(String))],
        elementId: p.elementId,
        canonicalId: p.canonicalId,
        draftId: p.draftId ?? null,
        siteId,
        userId: p.craft?.currentUser?.id ?? null,
        userName: p.craft?.currentUser?.name ?? null,
        craft: p.craft,
        // The server refused the user before the join: 'section' (no co-edit permission for the section).
        denied: p.multiplayer?.denied ?? null,
    };
}

/** The field path of an editable, for example "fields.richBody", or null. */
function fieldPath(editable) {
    const raw = editable.closest('[data-ui-control-path]')?.dataset.uiControlPath;
    if (!raw) return null;
    try {
        return JSON.parse(raw).join('.');
    } catch {
        return null;
    }
}

/**
 * Starts the session of a room. `resumed` is the Yjs state vector of the session that this tab ended
 * on the idle timeout, when the tab joins again; else null.
 */
function startSession(context, resumed = null) {
    const current = {
        context,
        doc: new Y.Doc(),
        bindings: new Map(),
        // Empty fields that wait for their content from the room: editable → { editor, release }.
        waiting: new Map(),
        ready: false,
        seed: false,
        // When this client became ready (Date.now()), and the paths of the page's fields at that time:
        // the fields at the join, which only the seed fills (awareness.mayFill).
        readyAt: null,
        joinFields: new Set(),
        transport: null,
        awareness: null,
        form: null,
        // Open slideouts of nested entries: panel → { scope, form }.
        slideouts: new Map(),
        ui: null,
        // Who wrote which text in this session. NO_AUTHORSHIP when the admin turned author colors off.
        authorship: NO_AUTHORSHIP,
        /**
         * The protection of a field key (policy.js) for this page's user: 'readonly', 'hidden' or null.
         * This page never writes a protected field into the room: the other members would drop the update.
         */
        protects: (key) => protectionOf(current.transport?.policyOf(context.userId), key),
        /** The claims of value fields: { max } in ms, or null when they are off. */
        claims: () => (config?.claims === true ? { max: Math.max(1, Number(config.claimMaxTime) || 1800) * 1000 } : null),
        /** The claims that a moderator ended (locks.js). */
        endedClaims: createEndedClaims(),
        /** May this user end the claims of others (the moderate permission)? */
        moderates: () => config?.moderate === true,
        /** Ends another member's claim. True when the server took the request. */
        endClaim: (userId, scopeId, key, since) => endClaim(context, userId, scopeId, key, since),
        /** A notice about this room (locks.js: the end of this user's claim). */
        notify: (text) => showNotice(text, { room: context.room }),
        /** The soft locks on value fields: { idle } in ms, or null when they are off. */
        softLocks: () => (config?.softLocks === true ? { idle: Math.max(0, Number(config.softLockIdle) || 0) * 1000 } : null),
        /** Is any field hidden for this page's user? */
        hidesAny: () => Object.values(current.transport?.policyOf(context.userId) ?? {}).includes('hidden'),
        /**
         * Tells if this client leads the work on a field (seed, post-fixes, stored values): the leader
         * of the scope among the members who may change the field. A member with the field protected
         * never does it, so the next member does. Not a member that just joined, until it knows the
         * others' awareness states (transport.settled()): it would count as the leader without them.
         */
        leads: (scopeId, key) => current.transport.settled() && !current.protects(key) && current.awareness.isLeader(scopeId, writerOf(current, key)),
        /**
         * As leads(), for filling a field that the room lacks (awareness.mayFill): at the join the seed,
         * after the join the leader, after the tie-break of a slideout.
         */
        fills: (scopeId, key, atJoin = false) => current.transport.settled() && !current.protects(key) && current.awareness.mayFill(scopeId, { atJoin, mayLead: writerOf(current, key) }),
    };
    session = current;
    current.ui = createPresenceUi(current, {
        options: menuOptions(context),
        onFollow: (member) => current.follow?.toggle(member),
        onRemove: config.moderate ? (member) => removeMember(context, member) : null,
    });
    current.transport = connect(current, context.craft ?? {});
    current.awareness = createAwareness(current, current.transport);
    // A new member that is settled may lead: the others learn it with its next state.
    current.transport.listen('settled', () => current.awareness.publish());
    if (authorColors()) {
        current.authorship = createAuthorship({
            doc: current.doc,
            user: { id: context.userId, name: context.userName ?? null },
            remote: () => current.awareness.remote(),
            textOf: (key) => [current.form, ...[...current.slideouts.values()].map(({ form }) => form)].map((form) => form?.textOf(key)).find(Boolean) ?? null,
            ownClients: ownClients(context.room, current.doc.clientID),
            isStored: (origin) => origin === SYSTEM_ORIGIN,
        });
        current.editorAuthors = editorAuthors(current);
        // The page takes each member's user at once, also with the colors off: a member can leave before the user turns them on.
        current.transport.listen('aw', () => current.authorship.confirm());
    }
    current.follow = followMode(current);
    if (config.anchoredComments) current.comments = anchoredComments(current, context);
    current.form = bindForm(current, { origin: ORIGIN });
    listenToRoom(current);
    // The form waits until the tab knows the room: an edit before that would be lost.
    if (resumed) {
        holdForms(current, true);
        const check = () => {
            if (session !== current || current.ready) return;
            if (current.transport.receiving()) current.rejoinTimer = setTimeout(check, 1000);
            else leaveEndedRoom(current);
        };
        current.rejoinTimer = setTimeout(check, REJOIN_LIMIT);
    }
    current.transport.ready.then(({ seed, full }) => {
        if (session !== current) return;
        clearTimeout(current.rejoinTimer);
        holdForms(current, false);
        if (resumed && (seed || !hasState(current.doc, resumed))) {
            leaveEndedRoom(current, { full });
            return;
        }
        current.ready = true;
        current.seed = seed;
        current.readyAt = Date.now();
        current.joinFields = pageFieldPaths();
        // The others learn of this client at once, for carets and for the choice of the leader.
        current.awareness.publish();
        current.form.start();
        queueScan();
    });
    document.dispatchEvent(new CustomEvent('multiplayer:session-start', { detail: session }));
}

/**
 * The client IDs of this tab's earlier sessions in a room (a reload, an idle rejoin), and the new one:
 * the user's own earlier text keeps its color. The list is in the tab's session storage.
 */
function ownClients(room, clientId) {
    const key = `multiplayer:clients:${room}`;
    let list = [];
    try {
        list = JSON.parse(sessionStorage.getItem(key) ?? '[]').filter(Number.isInteger);
    } catch {
        // No storage, or a value that is not a list: the tab has no earlier clients.
    }
    const earlier = list.slice(-20);
    try {
        sessionStorage.setItem(key, JSON.stringify([...earlier, clientId]));
    } catch {
        // No storage: the earlier text has no color after a reload.
    }
    return earlier;
}

/** May users turn on author colors? The admin setting. */
const authorColors = () => config.authorColors !== false;

/** The presence bar menu: the moderator actions, and the user preferences, each with the admin default from the config. */
function menuOptions(context) {
    return [
        ...(config.moderate ? [{ label: t('End session for everyone'), onClick: () => endForEveryone(context) }] : []),
        // Other people's carets, name tags and selections.
        preferenceOption(context.userId, { name: 'carets', label: t('Show other people’s carets'), fallback: config.showCarets !== false, apply: showCarets }),
        // Author colors in plain text fields and CKEditor fields; off until the user turns them on.
        // The legend lists who has which color, also the members who left the room.
        ...(authorColors()
            ? [{ ...preferenceOption(context.userId, { name: 'authors', label: t('Show author colors'), fallback: false, apply: showAuthors }), legend: () => session?.authorship.people() ?? [] }]
            : []),
    ];
}

/** Sends a moderator action of the room. True when the server took it; else the page shows `failText`. */
async function moderatorAction(context, action, body, failText) {
    try {
        const response = await postJson(context.craft ?? {}, `multiplayer/rooms/${action}`, { room: context.room, ...body });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return true;
    } catch (error) {
        console.error(`[multiplayer] Moderator action ${action} failed`, error);
        showNotice(failText, { room: context.room });
        return false;
    }
}

/** Ends the room's session for every member, after a confirmation (moderators only). */
async function endForEveryone(context) {
    if (!window.confirm(t('End the live session for everyone in this room? Each member keeps their content and edits alone.'))) return;
    if (!(await moderatorAction(context, 'end', {}, t('The session did not end. Try again.')))) return;
    // A page that is not in the room (it edits alone) gets no `ended` message of its own.
    if (session?.context.room !== context.room || !session.transport.mode()) showNotice(t('You ended the live session for everyone.'), { room: context.room });
}

/** A moderator ends another member's claim of a field. Every page drops it (`claim-ended`). */
const endClaim = (context, userId, scope, key, since) => moderatorAction(context, 'end-claim', { userId, key, scope, since }, t('The claim did not end. Try again.'));

/** A moderator removes one member from the room. The others drop the member's messages. */
async function removeMember(context, member) {
    const name = member.name ?? t('Someone');
    if (!window.confirm(t('Remove {name} from the live session? {name} keeps their content and cannot join this room again for some time.', { name }))) return;
    await moderatorAction(context, 'remove', { userId: member.id }, t('{name} was not removed. Try again.', { name }));
}

/**
 * Follow mode: the page shows the followed member's place, and the bar shows an indicator with
 * a stop button. The user's own input, Escape, the stop button, or the member's leave ends it.
 */
function followMode(current) {
    const follow = createFollow({
        awareness: current.awareness,
        transport: current.transport,
        go: (place, clientId, moved) =>
            showPlace(place, clientId, moved, {
                scopeOf: (id) => (id === 'page' ? PAGE_SCOPE : [...current.slideouts.values()].find(({ scope }) => scope.id === id)?.scope),
                editableOf: (field) => bindingOf(current, field)?.[0],
                cardOf: (id) => pageCardOf(id),
            }),
        // A click in the presence bar (another avatar) or on the indicator is not the user's own work.
        ignore: inPresenceUi,
        onChange(member, reason, was) {
            current.ui.setFollowing(member, () => follow.stop('stop'));
            if (reason === 'left') {
                showNotice(t('{name} left the room. Follow mode stopped.', { name: was?.name ?? t('Someone') }), { room: current.context.room });
            }
        },
    });
    return follow;
}

/** The binding of a CKEditor field key: [editable, entry], or undefined. */
const bindingOf = (current, field) => [...current.bindings].find(([, entry]) => entry.field === field);

/** Makes the page's forms inert, or lets them work again. */
function holdForms(current, hold) {
    current.held = hold;
    for (const form of document.querySelectorAll(`#content-main, ${SLIDEOUT}`)) form.toggleAttribute('inert', hold);
}

/**
 * An idle tab joined again, but the room is not the one that it left: all members left while it was
 * away (the tab is the seed), the room started again without its content, or the server refused it.
 * Others can have saved newer content, or this tab has changes that the room does not have, so neither
 * side may overwrite the other. The tab stays out of the room: the form works as without the plugin,
 * and a reload joins the room again.
 */
function leaveEndedRoom(current, { full = false } = {}) {
    // The tab's place went to another editor while it was away.
    if (full) stopLive(current, FULL_NOTICE());
    else stopLive(current, t('The live session ended while this tab was hidden. Reload the page to edit live again.'));
}

/** The notice of a member whom a full room refused. */
const FULL_NOTICE = () => t('This live session is full: you edit alone. Reload the page to try again.');

/**
 * Stops live editing in the session's room until a reload, or until the page shows another page and
 * then this one again: the page does not join the room before that, the room gets none of this tab's
 * form values, and the form keeps its content. A sticky notice says why, with a reload link.
 */
function stopLive(current, text) {
    const { room } = current.context;
    closedRooms.stop(room);
    endSession({ send: false });
    showNotice(text, { href: sameOriginUrl(location.href), linkText: t('Reload the page'), sticky: true, room });
}

/** The label of a form path, as the page shows it, or the last part of the path. */
const labelOfPath = (path) => labelOf(document.querySelector(`[data-ui-control-path="${CSS.escape(JSON.stringify(path))}"]`), path);

/**
 * Loads the stored values of some paths into the room: text and value fields through the form,
 * rich text fields through their editor. The bindings send them to the others like an edit.
 */
async function loadStored(current, paths) {
    const craft = current.context.craft ?? {};
    let values = [];
    try {
        const response = await postJson(craft, 'multiplayer/rooms/stored', { room: current.context.room, paths });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        ({ values } = await response.json());
    } catch (error) {
        console.warn('[multiplayer] Cannot load the stored values', error);
        return;
    }
    if (session !== current) return;
    const { skipped } = current.form.applyStored(values);
    for (const path of skipped) {
        const value = values.find((entry) => entry.path.join('.') === path.join('.'))?.value;
        const entry = bindingOf(current, path.join('.'))?.[1];
        if (entry && typeof value === 'string' && entry.editor.getData() !== value) entry.editor.setData(value);
    }
    current.transport.flush();
}

/**
 * Gives the nested entries in the CKEditor fields their new IDs after a save. Craft copies a draft's
 * own nested entries into the live entry and deletes the originals, so `<craft-entry>` tags with the old
 * IDs would point at entries that do not exist any more. `ids` maps old IDs to new ones (SaveListener::
 * nestedDuplicated()). Every member does this: they all write the same values, so the room agrees, and it
 * does not depend on one member who may be leaving the page.
 */
function remapEntries(current, ids) {
    const map = new Map(Object.entries(ids ?? {}).map(([from, to]) => [String(from), String(to)]));
    if (!map.size) return 0;
    let changed = 0;
    for (const { editor } of current.bindings.values()) {
        if (!editor?.model?.schema?.isRegistered('craftEntryModel')) continue;
        // Not an undo step: an undo would point the tags to the deleted entries again.
        editor.model.enqueueChange({ isUndoable: false }, (writer) => {
            for (const { item } of editor.model.createRangeIn(editor.model.document.getRoot())) {
                if (!item.is?.('element', 'craftEntryModel')) continue;
                const to = map.get(String(item.getAttribute('entryId')));
                if (to === undefined) continue;
                writer.setAttribute('entryId', to, item);
                changed++;
            }
        });
    }
    return changed;
}

/** Listens to the room: the server messages (SERVER_TYPES in transport.js), and what the transport tells its listeners. */
function listenToRoom(current) {
    const self = (message) => String(message.by?.id) === String(current.context.userId);
    // A message about this room: it goes when the page changes to another room (clearNotices in scan).
    const notify = (text, options = {}) => showNotice(text, { ...options, room: current.context.room });
    const byName = (message) => message.by?.name ?? t('Someone');
    // The member is gone for this page, without a leave: no caret, and follow mode stops.
    const forgetMember = (userId) => {
        current.awareness.forgetUser(userId);
        if (current.follow.following()?.id === String(userId)) current.follow.stop('left');
    };
    // The live entry was saved (SaveListener.php). The members' drafts take the saved card lists (`cards`:
    // the cards that the save replaced), and the nested entries in CKEditor fields get their new IDs (`ids`).
    current.transport.onServer('saved', (message) => {
        if (session !== current) return;
        // A later part of the same save: it has only more new IDs of nested entries.
        if (message.part) {
            if (!self(message) && remapEntries(current, message.ids)) current.transport.flush();
            return;
        }
        // The user who saved leaves the page, and their draft is gone: only the others rebase.
        if (self(message)) {
            current.form.pauseCards(5000);
            return;
        }
        const who = byName(message);
        // A save on another site of the entry: this room's values stay, but the fields that all sites
        // share can have new values, which this page does not show yet. The card lists stay too: the
        // save gave no card of this room a new ID, and a rebase to the saved list would delete the
        // members' unsaved cards.
        if (message.otherSite) {
            notify(t('{name} saved this entry on another site. Fields that all sites share can have new values. Reload the page to see them.', { name: who }));
            return;
        }
        current.form.rebaseCards(message.cards);
        if (remapEntries(current, message.ids)) current.transport.flush();
        if (!current.context.drafts) {
            notify(t('{name} saved the changes of everyone in this room.', { name: who }));
            return;
        }
        notify(t('{name} saved the entry. You now edit the saved version.', { name: who }));
    });
    // Somebody who is not in the room changed its element (SaveListener::changedOutside()). Without
    // this, the members' next autosave would store the room's old values over the change. One member
    // loads the stored values of the changed paths into the room; every member gets a notice.
    current.transport.onServer('outside', (message) => {
        if (session !== current) return;
        // Only the values that this page shows: the message can name a value that the form has no
        // control for (outside.js).
        const paths = outsidePaths(message.paths, current.form.paths(), (path) => Boolean(boxOf(PAGE_SCOPE, keyOf(path))));
        const names = paths.map(labelOfPath);
        const who = byName(message);
        if (!paths.length) {
            notify(t('{name} changed this entry outside the live session. Check the fields before you save.', { name: who }), { sticky: true });
            return;
        }
        notify(t('{name} changed {fields} outside the live session. The fields now show the stored values.', { name: who, fields: names.join(', ') }), { sticky: true });
        // Every page: the stored text comes to the other members as a remote change, and the user's
        // steps from before would bring old text into it.
        current.form.clearUndo(paths);
        current.form.expectStored(paths);
        // For each path, the leader among the members who may change it.
        const mine = paths.filter((path) => current.leads(null, fieldKey(null, path)));
        if (mine.length) loadStored(current, mine);
    });
    // A member discarded the unsaved changes. Their page sends the saved values to the room, so every
    // form goes back to the saved entry; this only tells the others why.
    current.transport.onServer('discarded', (message) => {
        if (session !== current || self(message)) return;
        notify(t('{name} discarded the unsaved changes. The fields show the saved entry again.', { name: byName(message) }));
    });
    // The UpdateGuard dropped an update of a member: it changes a field that is protected for them
    // (guard.js). The transport drops their later updates too; tell the user once (the console has more).
    current.transport.listen('rejected', ({ name }) => {
        if (session !== current) return;
        notify(t('The changes of {name} no longer reach you.', { name: name ?? t('Someone') }), { sticky: true });
    });
    // A watcher: an editor filled the room again from its form (transport.js `seeded`). Start the
    // session again with an empty document, so that the old state and the new one do not add up.
    current.transport.listen('reseed', () => {
        setTimeout(() => {
            if (session !== current) return;
            endSession({ send: false });
            scan();
        });
    });
    current.transport.onServer('revoked', (message) => {
        if (session !== current) return;
        if (String(message.userId) === String(current.context.userId)) {
            // This user's access changed: stop, and keep the form as it is (their autosave still runs
            // with Craft's own checks). Their pending edits do not go to the room any more.
            stopLive(current, t('Your access to this room changed, so live editing stopped. Reload the page to go on.'));
            return;
        }
        forgetMember(message.userId);
    });
    // Another seed filled the room again while this page was away (transport.js, sameRoom()): the
    // page's document and the room's document must not merge. The tab stays out of the room.
    current.transport.listen('restarted', () => {
        if (session === current) stopLive(current, t('The live session started again without this page. Reload the page to edit live again.'));
    });
    // The room refused this member because it is full: a rejoin after a lost connection.
    current.transport.listen('full', () => {
        if (session === current) stopLive(current, FULL_NOTICE());
    });
    // A moderator removed a member. The transport already drops the member's messages.
    current.transport.onServer('removed', (message) => {
        if (session !== current) return;
        if (String(message.userId) === String(current.context.userId)) {
            stopLive(current, t('{name} removed you from the live session. You edit alone. You can join again later.', { name: byName(message) }));
            return;
        }
        forgetMember(message.userId);
    });
    // A moderator ended a member's claim: every page drops it, and the holder's page releases it
    // (locks.js). The pages draw the locks again.
    current.transport.onServer('claim-ended', (message) => {
        if (session !== current || message.userId == null || typeof message.k !== 'string' || typeof message.sc !== 'string' || !Number.isFinite(message.since)) return;
        current.endedClaims.end(message);
        current.awareness.render();
    });
    // A moderator ended the session: every member stops live editing and keeps the form as it is.
    current.transport.onServer('ended', (message) => {
        if (session !== current) return;
        stopLive(current, self(message) ? t('You ended the live session for everyone. You edit alone. Reload the page to join again.') : t('{name} ended the live session. You edit alone. Reload the page to join again.', { name: byName(message) }));
    });
    // The shared draft was applied and does not exist any more: the session ends, and a notice links to
    // the entry. With `replaced`: a save of the owner entry gave this nested entry a new ID, and the link
    // goes to the entry with that ID.
    current.transport.onServer('applied', (message) => {
        if (session !== current) return;
        closedRooms.apply(current.context.room);
        endSession();
        closedForm = document.getElementById('content-main');
        closedForm?.setAttribute('inert', '');
        // Not every browser moves the focus out of an element that becomes inert: keystrokes would still
        // reach the field, and Craft would send requests for the draft that is gone.
        if (closedForm?.contains(document.activeElement)) document.activeElement.blur();
        const text = message.replaced
            ? t('{name} saved the entry that has this entry in it. The save replaced this entry, so live editing stopped.', { name: byName(message) })
            : self(message)
            ? t('You applied this draft to the entry. The draft does not exist any more, so live editing stopped.')
            : t('{name} applied this draft to the entry. The draft does not exist any more, so live editing stopped.', { name: byName(message) });
        notify(text, {
            href: sameOriginUrl(message.url),
            linkText: t('Open the entry'),
            sticky: true,
        });
    });
}

/**
 * Ends the session. Changes that the form watcher has not seen yet, and updates in the transport's
 * batch, go out before the room closes. `send: false` drops them: the server revoked this user's access,
 * and the room must not get their edits after that.
 */
function endSession({ send = true } = {}) {
    if (!session) return;
    clearTimeout(session.rejoinTimer);
    if (session.held) holdForms(session, false);
    if (send) checkNow();
    for (const { form } of session.slideouts.values()) form.destroy();
    session.slideouts.clear();
    session.form.destroy();
    session.follow.stop('end');
    session.awareness.destroy();
    session.ui.destroy();
    session.transport.destroy({ flush: send });
    for (const { release } of session.waiting.values()) release();
    for (const { binding, undo } of session.bindings.values()) {
        undo.destroy();
        binding.destroy();
    }
    session.editorAuthors?.destroy();
    session.comments?.destroy();
    session.authorship.destroy();
    session.doc.destroy();
    document.dispatchEvent(new CustomEvent('multiplayer:session-end', { detail: session }));
    session = null;
}

/** Tells if a user may change the field: it is not protected for them (policy.js). */
function writerOf(current, key) {
    return (userId) => !protectionOf(current.transport.policyOf(userId), key);
}

/**
 * The paths of the fields of the page scope (the main form and the sidebar, not a slideout), as
 * fieldPath() gives them. The form binding of the page counts the same fields as at the join.
 */
function pageFieldPaths() {
    const paths = new Set();
    for (const box of document.querySelectorAll('[data-ui-control-path]')) {
        const path = box.closest(SLIDEOUT) ? null : fieldPath(box);
        if (path) paths.add(path);
    }
    return paths;
}

/**
 * Locks an editor until its Yjs field has content from the room, or until this client may fill it
 * (it became the leader of the field's scope), then lets the next scan bind it. There is no fixed
 * timeout: only one client of a scope fills a field (awareness.mayFill).
 */
function waitForContent(editable, editor, fragment, mayFill) {
    editor.enableReadOnlyMode(LOCK);
    const stop = waitToFill(fragment, mayFill, () => {
        release();
        if (!session?.waiting.delete(editable)) return;
        queueScan();
    });
    function release() {
        stop();
        editor.disableReadOnlyMode(LOCK);
    }
    session.waiting.set(editable, { editor, release });
}

/**
 * Binds the CKEditor fields of the main form, and of each open slideout. A slideout's fields get the
 * scope as a prefix ("element:269|fields.richBody"): the paths of the two forms are the same.
 */
function bindEditors() {
    const main = document.getElementById('content-main');
    if (main) bindEditorsIn(main, null);
    for (const { scope } of session.slideouts.values()) bindEditorsIn(scope.panel, scope.id);
}

/** The CKEditor 5 version on the page, or null when the page has no CKEditor. */
function ckeditorVersion() {
    return typeof globalThis.CKEDITOR_VERSION === 'string' ? globalThis.CKEDITOR_VERSION : null;
}

/** Warns once when the page's CKEditor has another major version than the one the binding is tested with. */
function checkCkeditorVersion() {
    if (ckeditorChecked) return;
    ckeditorChecked = true;
    const version = ckeditorVersion();
    const major = Number.parseInt(version ?? '', 10);
    if (version && major !== TESTED_CKEDITOR_MAJOR) {
        console.warn(`[multiplayer] CKEditor ${version} is not tested with the co-editing binding (tested: ${TESTED_CKEDITOR_MAJOR}.x). Rich text fields may not merge correctly.`);
    }
}

function bindEditorsIn(root, scopeId) {
    for (const editable of root.querySelectorAll(EDITABLE)) {
        const editor = editable.ckeditorInstance;
        if (!editor || session.bindings.has(editable) || session.waiting.has(editable)) continue;
        checkCkeditorVersion();
        if (!scopeId && editable.closest(SLIDEOUT)) continue;
        const path = fieldPath(editable);
        if (!path) continue;
        const field = fieldKey(scopeId, path);
        // A protected field is not bound: the binding would write the editor's post-fixes into the room.
        // It keeps the value of the page load, read-only (Craft shows it editable when only a field of
        // the same handle in another entry type is protected).
        if (session.protects(field)) {
            editor.enableReadOnlyMode(PROTECTED_LOCK);
            continue;
        }
        const fragment = session.doc.getXmlFragment(field);
        // Who fills an empty field: at the join the seed, after it the leader of the field's scope among
        // the members who may change the field. A slideout's fields are never at the join: mayFill
        // reads atJoin only for the page.
        const atJoin = session.joinFields.has(path);
        const mayFill = () => session.fills(scopeId, field, atJoin);
        if (fragment.length === 0 && !mayFill()) {
            waitForContent(editable, editor, fragment, mayFill);
            continue;
        }
        // The post-fix leader of the field's scope, and a wait that follows the transport (editor-options.js).
        const binding = bind(editor, fragment, { origin: ORIGIN, systemOrigin: SYSTEM_ORIGIN, ...postFixOptions(session, scopeId, field) });
        const undo = bindUndo(editor, fragment, binding, ORIGIN);
        // The undo copies keep their authors; undo.destroy() ends this with the manager.
        session.authorship.trackUndo(undo.manager);
        const entry = { field, editor, binding, undo };
        session.bindings.set(editable, entry);
        session.awareness.track(editable, entry);
    }
}

function unbindDetached() {
    for (const [editable, entry] of session.bindings) {
        if (editable.isConnected && editable.ckeditorInstance === entry.editor) continue;
        session.awareness.untrack(editable);
        entry.undo.destroy();
        entry.binding.destroy();
        session.bindings.delete(editable);
    }
    for (const [editable, entry] of session.waiting) {
        if (editable.isConnected && editable.ckeditorInstance === entry.editor) continue;
        entry.release();
        session.waiting.delete(editable);
    }
}

/**
 * The element ID of a slideout, when it edits a nested entry of the page's element: a card on the page
 * that the element owns (a shared draft; in a live entry, the entry or the user's provisional draft).
 * Other slideouts (a related entry) are not co-edited: the room's join check covers only the
 * element and its nested entries.
 */
function slideoutElementId(panel) {
    const href = panel.querySelector('.slideout-screen__edit-link')?.getAttribute('href') ?? '';
    const id = href.match(/\/edit\/(\d+)(?:[-?/]|$)/)?.[1];
    if (!id) return null;
    return pageCardOf(id) ? id : null;
}

/** The card of a nested element on the page (not in a slideout) that the page's element owns, or null. */
function pageCardOf(id) {
    const owners = [...(currentContext()?.owners ?? session.context.owners), ...session.form.cardOwners()];
    return [...document.querySelectorAll(`[data-id="${CSS.escape(String(id))}"][data-owner-id]`)].find(
        (el) => owners.includes(el.dataset.ownerId) && !el.closest(SLIDEOUT),
    ) ?? null;
}

/**
 * Starts a form binding for each new slideout, and ends the bindings of closed ones. A new slideout is
 * a tie-break: this client tells the room that it has the scope open, and fills the slideout's empty
 * fields only after one round trip (scopeWait, awareness.mayFill), and only as the scope's leader.
 */
function scanSlideouts() {
    const open = new Set();
    const added = [];
    for (const panel of document.querySelectorAll(SLIDEOUT)) {
        const id = slideoutElementId(panel);
        if (!id) continue;
        open.add(panel);
        let entry = session.slideouts.get(panel);
        if (entry && entry.scope.id !== `element:${id}`) {
            entry.form.destroy();
            entry = null;
        }
        if (entry) {
            entry.form.scan();
            continue;
        }
        const scope = slideoutScope(panel, id);
        const form = bindForm(session, { origin: ORIGIN, scope });
        session.slideouts.set(panel, { scope, form });
        session.comments?.scope(scope.id);
        added.push(form);
    }
    for (const [panel, entry] of session.slideouts) {
        if (open.has(panel) && panel.isConnected) continue;
        entry.form.destroy();
        session.slideouts.delete(panel);
    }
    // The tie-break starts before the new forms do: they may fill nothing until it ends.
    session.awareness.setScopes(['page', ...[...session.slideouts.values()].map((entry) => entry.scope.id)], slideoutWait());
    for (const form of added) form.start();
}

/** The tie-break wait of a new slideout (scopeWait). Alone in the room, nobody else can open it. */
function slideoutWait() {
    const others = session.awareness.remote().size > 0 || session.transport.members().some((m) => String(m.id) !== String(session.context.userId));
    return others ? scopeWait(session) : 0;
}

// The config (undefined while it loads, and after a failed load): the kinds of rooms, and if the
// settings turn them on.
let config;
let configLoading = false;

/** The co-editing context of the current page. Loads the config on the first edit page. */
function currentContext() {
    const props = editPageProps(inertiaPage());
    if (!props) return null;
    if (config === undefined) {
        if (!configLoading) {
            configLoading = true;
            loadConfig(props.craft).then((loaded) => {
                // A failed load is not kept: scan again when loadConfig() may try again.
                if (loaded.failed) {
                    setTimeout(() => {
                        configLoading = false;
                        queueScan();
                    }, Math.max(0, loaded.retryAt - Date.now()));
                    return;
                }
                config = loaded;
                startIdleWatch((config.idleTimeout ?? 0) * 60_000);
                queueScan();
            });
        }
        return null;
    }
    return pageContext(props, config.kinds ?? []);
}

// The idle timeout: a hidden tab leaves the room after the idle time. The transport says goodbye
// and stops polling, and another member becomes the leader. When the tab shows again, scan() starts a
// new session: it joins with `hello` and `sync` and gets the room's newest content.
let idleWatch = null;
// The room that the idle tab left, and the Yjs state vector of its document then.
let away = null;

/** Starts the idle watch with this idle time in milliseconds (0: no timeout). */
function startIdleWatch(timeout) {
    idleWatch?.stop();
    idleWatch = watchIdle({ timeout, onIdle: leaveIdle, onActive: queueScan });
}

function leaveIdle() {
    if (!session) return;
    away = { room: session.context.room, vector: Y.encodeStateVector(session.doc) };
    endSession();
}

/** Tells if the settings allow co-editing in the context's room kind. */
function kindAllowed(context) {
    // A disabled config still starts a session: the bar tells the user why they edit alone.
    return !config.enabled || config.kinds.some((k) => k.name === context.kind && k.enabled);
}

function scan() {
    const context = currentContext();
    if (session && session.context.room !== context?.room) endSession();
    // Another page: the closed form is gone, or Inertia keeps the element for the new page.
    if (closedForm && !closedRooms.applied(context?.room)) {
        closedForm.removeAttribute('inert');
        closedForm = null;
    }
    // The messages about another room go, the sticky ones too.
    clearNotices(context?.room ?? null);
    // An idle tab joins again when it shows.
    if (idleWatch?.idle()) return;
    // On a page without a room, `away` and `context` are both null.
    const resumed = away && away.room === context?.room ? away.vector : null;
    away = null;
    if (closedRooms.visit(context?.room ?? null) || !context || !kindAllowed(context)) return;
    if (!session) startSession(context, resumed);
    unbindDetached();
    if (session.ready) {
        scanSlideouts();
        bindEditors();
        session.form.scan();
        session.comments?.decorate();
    }
}

let queued = false;
function queueScan() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
        queued = false;
        scan();
    });
}

// The plugin's own drawing (presence marks on each scroll and remote keystroke) does not need a scan.
new MutationObserver((records) => {
    if (needsScan(records)) queueScan();
}).observe(document.documentElement, { childList: true, subtree: true });
window.addEventListener('popstate', queueScan);
// Leave the room when the page goes away (a full page load, a closed tab). The WebSocket closes by
// itself, but the HTTP relay would keep the member until it times out. A page that the browser shows
// again from its back-forward cache joins again.
window.addEventListener('pagehide', () => endSession());
window.addEventListener('pageshow', (event) => {
    if (event.persisted) queueScan();
});
document.addEventListener('inertia:navigate', queueScan);

// Before Inertia replaces the page, send the form's local changes that the watcher has not seen yet.
// "Discard changes" needs this: Craft resets this page's form to the saved entry and then reloads the
// page. When the visit starts, the form already shows the saved values. If the room did not get them
// first, the reloaded form would take the room's old values back. The form watcher polls only every
// 400 ms, so it can miss them.
function checkNow() {
    if (!session) return;
    session.form.check();
    for (const { form } of session.slideouts.values()) form.check();
    session.transport.flush();
}
document.addEventListener('inertia:start', checkNow);
// The page's own save names its room (save-mark.js). A page that left the room, or that stopped live
// editing, has no session: its save is an outside change for the room.
markSaves(document, () => session?.context.room ?? null);
// A field type that a plugin registers late: scan the open forms again.
onRegistryChange(queueScan);
queueScan();

/**
 * The hooks of the end-to-end suites. Not an API: a page has them only with the debug flag (transport.js,
 * DEBUG), because they change the room's settings for this page (soft locks, claims, the idle time).
 */
const testHooks = () => ({
    testing: {
        showNotice,
        /** True while the tab is idle and out of the room. */
        get idle() {
            return idleWatch?.idle() ?? false;
        },
        /** Sets another idle time in milliseconds (0: no timeout), so that a test does not wait 30 minutes. */
        idleTimeout: startIdleWatch,
        /** Turns the soft locks on or off, with an idle time in seconds, so that a test does not need the setting. */
        softLocks(on, idle = 60) {
            if (!config) return;
            config.softLocks = on;
            config.softLockIdle = idle;
            if (session?.awareness) session.awareness.render();
        },
        /** Turns the claims on or off, with a maximum time in seconds, so that a test does not need the setting. */
        claims(on, max = 1800) {
            if (!config) return;
            config.claims = on;
            config.claimMaxTime = max;
            if (session?.awareness) session.awareness.render();
        },
        /** The author ranges of a plain text field (field key: policy.js), or null without authorship. */
        authors: (key) => session?.authorship.ranges(key) ?? null,
    },
});

window.CraftMultiplayer = {
    Y,
    /** The extension API for field types of other plugins (registry.js). */
    fields: fieldRegistry,
    ...(DEBUG ? testHooks() : {}),
    get session() {
        return session;
    },
    /** The state of the session, or null: the room, the members, and each bound field with any mismatch between the editor and Yjs. */
    status() {
        if (!session) return null;
        return {
            room: session.context.room,
            ready: session.ready,
            seed: session.seed,
            clientId: session.doc.clientID,
            transport: session.transport.mode(),
            fallback: session.transport.fallback(),
            ckeditor: ckeditorVersion(),
            members: session.transport.members(),
            others: session.awareness.states(),
            leader: session.awareness.isLeader(),
            waiting: [...session.waiting.keys()].map(fieldPath),
            fields: [...session.bindings.values()].map(({ field, binding }) => ({ field, mismatches: binding.check() })),
            form: session.form.status(),
            slideouts: [...session.slideouts.values()].map(({ scope, form }) => ({ scope: scope.id, form: form.status() })),
        };
    },
};

// Plugins whose script runs before this one wait for this event; event.detail is window.CraftMultiplayer.
document.dispatchEvent(new CustomEvent('multiplayer:ready', { detail: window.CraftMultiplayer }));
