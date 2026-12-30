// Card lists of the form binding (Matrix in cards view, Addresses): the IDs of the entries and a change
// token in 'form-structure'. A remote change reloads the list, with Craft's own 'reorderNestedElements'
// broadcast. In a live entry, each member's list belongs to their own provisional draft: so the server
// first gives that draft the room's list (actions/multiplayer/cards/adopt).

import { postJson } from './channels.js';
import { boxOf, PAGE_SCOPE } from './renderers.js';

// Messages that this binding sends through Craft's broadcaster: the binding ignores them.
const PAGE_ID = 'craft-multiplayer';
// A change of a card list is sent only this long after the local user used the list or a slideout.
const ACTIVITY = 15000;
// After a rebase, a room list that lacks the local user's kept cards gets them back for this long: the
// time in which the rebased lists of the other members arrive.
const KEPT_TIME = 15000;
// A card that the local user added gets back into a room list that lacks it for this long after the
// page sent it: the time in which a list that another member sent at the same time arrives. After it, a
// list without the card is a delete. A list that names the card as gone is a delete at once.
const OWN_TIME = 15000;

const idsIn = (box) => [...new Set([...box.querySelectorAll('[data-id]')].map((el) => el.dataset.id))];

/** The IDs and the visible text of the cards: a card that is saved or edited changes its text. */
function signatureOf(box) {
    const cards = new Map();
    for (const el of box.querySelectorAll('[data-id]')) if (!cards.has(el.dataset.id)) cards.set(el.dataset.id, el.innerText.replace(/\s+/g, ' ').trim());
    return JSON.stringify([...cards]);
}

/**
 * The room's list `remote` with the local user's kept cards that it lacks. `local` is the list of
 * the user's rebase, and `kept` maps each kept card to the card that it is a changed copy of (or null).
 * A changed copy takes the place of its card. Another kept card goes after the card that was before it
 * in `local`, or at the end when that card is not in the list; a kept card at the top stays at the top.
 * The same rule as CardLists::keep() on the server.
 */
export function withKept(remote, local, kept) {
    const ids = [...remote];
    local.forEach((id, i) => {
        if (!kept.has(id) || ids.includes(id)) return;
        const at = kept.get(id) == null ? -1 : ids.indexOf(kept.get(id));
        if (at >= 0) return void (ids[at] = id);
        if (i === 0) return ids.unshift(id);
        const before = ids.indexOf(local[i - 1]);
        if (before < 0) ids.push(id);
        else ids.splice(before + 1, 0, id);
    });
    return ids;
}

/**
 * The cards that a page added to its list `before`: new ID → the card whose place it took (a changed
 * copy: the card at the same index is gone), or null. The shape of `kept` in withKept().
 */
export function addedCards(before, ids) {
    const added = new Map();
    ids.forEach((id, i) => {
        if (!before.includes(id)) added.set(id, before[i] !== undefined && !ids.includes(before[i]) ? before[i] : null);
    });
    return added;
}

/**
 * The room's list with the changes that a page made to its own list: `before` is the page's list before
 * the changes, `ids` the list now. The page's new cards go in as in withKept(), and the cards that the
 * page removed go out. The other cards of the room stay.
 */
export function withChanges(room, before, ids) {
    const merged = withKept(room, ids, addedCards(before, ids));
    return merged.filter((id) => ids.includes(id) || !before.includes(id));
}

/** The entry IDs of a cards view, in order. */
function cardIds(scope, key) {
    const box = boxOf(scope, key);
    return box ? idsIn(box) : null;
}

/**
 * Loads the page props again, after the server made the user's provisional draft: the cards view
 * then lists the draft's cards. Inertia keeps the page state, so the open editors stay.
 */
function reloadPage() {
    const router = document.getElementById('app')?.__vue_app__?.config?.globalProperties?.$inertia;
    if (router?.reload) router.reload({ preserveScroll: true, preserveState: true });
}

/**
 * Reloads a cards view. Its control listens for 'reorderNestedElements' on Craft's broadcast
 * channel, which never gets the messages of its own channel object: so post from a second one.
 */
function reloadCards(control) {
    const manager = control.control?.props?.manager;
    const name = window.Craft?.broadcaster?.name;
    if (!manager || !name) return;
    const channel = new BroadcastChannel(name);
    channel.postMessage({ event: 'reorderNestedElements', pageId: PAGE_ID, ownerId: manager.ownerId, attribute: manager.attribute, elementType: manager.elementType });
    channel.close();
}

/** The handler of the 'cards' kind. ctx is the binding (fields.js). */
export function cardsKind(ctx) {
    const { doc, session, structures, controls, last, scope, origin } = ctx;
    // The token of the last list that this client sent or applied, for each key.
    const lastToken = new Map();
    // When the local user last used a cards field, or a slideout: key → time.
    const touched = new Map();
    // One adopt request at a time for each list: key → the promise of the last one.
    const adopting = new Map();
    // After the local user's own save, the page leaves (or reloads), and its draft is gone. A card
    // reload then would ask Craft for the layout of a deleted draft. So hold remote card lists back.
    let cardsPausedUntil = 0;
    const heldCards = new Set();
    // After a rebase: the local user's cards that the save did not see (key → { ids, order, until }).
    // Each member puts their own rebased list into the room, and the last one wins. So for a short time
    // a room list that lacks these cards gets them back, instead of deleting them from the draft.
    // While a list's rebase runs, the remote lists of it wait (rebasing), as during a pause.
    const keptCards = new Map();
    const rebasing = new Set();
    // The page's list when it last equalled what the page sent or applied: key → IDs.
    const base = new Map();
    // The keys whose room list the page saw at the join and did not apply. A user who only opens a live
    // entry gets no provisional draft, so the page shows the entry's own list then.
    const unapplied = new Set();
    // The cards that the page added in a live entry: key → Map(ID → { of, until }), see OWN_TIME.
    const own = new Map();
    let unpatch = null;

    /** The room's list of a key ({ ids, token }), or null when the room has none or a broken one. */
    function roomList(key) {
        try {
            const list = JSON.parse(structures.get(key) ?? 'null');
            return Array.isArray(list?.ids) ? list : null;
        } catch {
            return null;
        }
    }

    /**
     * Puts a list into the room, with a new token. `gone`: the cards that the local user took out of the
     * list (a delete, or a card that its changed copy replaced). A member that added one of them then
     * knows that the sender had the card, and does not put it back.
     */
    function sendList(key, ids, gone = []) {
        if (!ctx.mayWrite(key)) return;
        const token = Math.random().toString(36).slice(2);
        lastToken.set(key, token);
        doc.transact(() => structures.set(key, JSON.stringify({ ids, token, ...(gone.length ? { gone } : {}) })), origin);
    }

    function push(key, bump = false) {
        const box = boxOf(scope, key);
        if (!box) return;
        const signature = signatureOf(box);
        if (!bump && signature === last.get(key)) return;
        last.set(key, signature);
        const ids = idsIn(box);
        // Send only a change that the local user made: in the field, or in a slideout of its entries.
        // A reload that the room asked for can differ in small ways (a relative date); sending that
        // back would make two clients reload each other without end.
        if (!bump && Date.now() - Math.max(touched.get(key) ?? 0, touched.get('slideout') ?? 0) > ACTIVITY) return;
        if (!ctx.mayWrite(key)) return;
        const before = base.get(key) ?? [];
        const live = session.context.kind === 'entry';
        if (live) {
            const mine = own.get(key) ?? new Map();
            for (const [id, of] of addedCards(before, ids)) mine.set(id, { of, until: Date.now() + OWN_TIME });
            own.set(key, mine);
        }
        // The page's list lacks the cards of the room's list: send the room's list with the page's
        // changes, not the page's list. Else each member would delete the room's other cards.
        const room = unapplied.delete(key) && live ? roomList(key) : null;
        const list = room ? withChanges(room.ids, before, ids) : ids;
        base.set(key, list);
        sendList(key, list, before.filter((id) => !ids.includes(id)));
        const control = controls.get(key);
        if (control && list.join(',') !== ids.join(',')) adoptList(key, control, list);
    }

    /** Gives the local user's draft a list, after the adopt requests of the key that are on their way. */
    function adoptList(key, control, ids) {
        const next = (adopting.get(key) ?? Promise.resolve())
            .then(() => adoptCards(control, ids))
            .then((result) => {
                if (ctx.state.destroyed || !result) return;
                if (result.created) reloadPage();
                else reloadCards(control);
            });
        adopting.set(key, next);
    }

    function apply(key) {
        if (Date.now() < cardsPausedUntil || rebasing.has(key)) {
            heldCards.add(key);
            return;
        }
        const control = controls.get(key);
        const remote = control && roomList(key);
        if (!remote) return;
        if (remote.token === lastToken.get(key)) return;
        lastToken.set(key, remote.token);
        unapplied.delete(key);
        const local = cardIds(scope, key) ?? [];
        let ids = remote.ids;
        const kept = keptCards.get(key);
        if (kept && Date.now() < kept.until) ids = withKept(ids, kept.order, kept.ids);
        else keptCards.delete(key);
        // Two members added a card at the same time, and the other member's list won: the local user's
        // new card goes back in. A card that a remote list had or names as gone is known to the room: no more.
        const mine = own.get(key);
        if (mine) {
            const gone = Array.isArray(remote.gone) ? remote.gone.map(String) : [];
            for (const [id, card] of mine) if (remote.ids.includes(id) || gone.includes(id) || !local.includes(id) || Date.now() > card.until) mine.delete(id);
            ids = withKept(ids, local, new Map([...mine].map(([id, card]) => [id, card.of])));
        }
        // The content, not the length: a changed copy takes the place of its card.
        if (ids.join(',') !== remote.ids.join(',')) sendList(key, ids);
        base.set(key, ids);
        // A shared draft: all members share the list's owner. A live entry with the same IDs: only the
        // cards' content changed. In both cases a reload is enough. Never make a provisional draft for
        // a user who only opened the entry.
        if (session.context.kind !== 'entry' || local.join(',') === ids.join(',')) {
            reloadCards(control);
            return;
        }
        adoptList(key, control, ids);
    }

    /**
     * Gives the local user's provisional draft the room's card list. Returns the server's answer, or
     * null when the list cannot change (the user may not, or the request failed).
     */
    const adoptCards = (control, ids) => postCards('adopt', control, { ids: ids.map(Number) });

    async function postCards(action, control, body) {
        const manager = control.control?.props?.manager;
        const craft = session.context.craft;
        if (!manager?.ownerId || !manager.fieldId || !craft?.actionUrl) return null;
        try {
            const response = await postJson(craft, `multiplayer/cards/${action}`, { room: session.context.room, ownerId: manager.ownerId, fieldId: manager.fieldId, ...body });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            return await response.json();
        } catch (error) {
            console.warn(`[multiplayer] Cannot ${action} the card list`, control.path.join('.'), error);
            return null;
        }
    }

    // Craft tells its other tabs about element saves through a broadcaster. When the local user saves
    // a nested element (in a slideout of a cards view), the other users reload that list.
    function patchBroadcaster() {
        if (unpatch) return;
        // Craft makes its broadcaster at its first broadcast. This message makes it, so that the binding
        // can listen to it.
        window.dispatchEvent(new CustomEvent('craft:broadcast', { detail: { event: 'craftMultiplayerHello', pageId: PAGE_ID } }));
        const broadcaster = window.Craft?.broadcaster;
        if (!broadcaster?.postMessage) return;
        const original = broadcaster.postMessage;
        broadcaster.postMessage = function (message, ...rest) {
            try {
                onBroadcast(message);
            } catch (error) {
                console.warn('[multiplayer] broadcast', error);
            }
            return original.call(this, message, ...rest);
        };
        unpatch = () => {
            broadcaster.postMessage = original;
        };
    }

    function onBroadcast(message) {
        if (!ctx.state.started || !message?.event || message.pageId === PAGE_ID) return;
        if (!/save|delete|reorder|duplicate|create|restore/i.test(message.event)) return;
        const mentioned = new Set([message.id, message.elementId, message.canonicalId, message.ownerId, ...(message.elementIds ?? []), ...(message.ids ?? [])].filter((x) => x != null).map(String));
        for (const [key, control] of controls) {
            if (control.kind !== 'cards') continue;
            const owner = String(control.control?.props?.manager?.ownerId ?? '');
            const ids = cardIds(scope, key) ?? [];
            if (mentioned.has(owner) || ids.some((id) => mentioned.has(id))) setTimeout(() => ctx.state.destroyed || push(key, true), 300);
        }
    }

    const onStructures = (event, transaction) => {
        if (transaction.origin === origin) return;
        for (const key of event.keysChanged) if (controls.get(key)?.kind === 'cards') apply(key);
    };
    structures.observe(onStructures);

    const onActivity = (event) => {
        const target = event.target;
        if (target?.closest?.('.slideout-panel, form.slideout-screen')) touched.set('slideout', Date.now());
        for (const [key, control] of controls) {
            if (control.kind === 'cards' && boxOf(scope, key)?.contains(target)) touched.set(key, Date.now());
        }
    };
    document.addEventListener('pointerdown', onActivity, true);
    document.addEventListener('keydown', onActivity, true);
    document.addEventListener('submit', onActivity, true);

    return {
        /** On the page: listen to Craft's broadcaster. */
        start() {
            if (ctx.onPage) patchBroadcaster();
        },
        adopt(key, control) {
            const box = boxOf(scope, key);
            last.set(key, box ? signatureOf(box) : null);
            const remote = roomList(key);
            const ids = box ? idsIn(box) : null;
            // Only the first time: a control that comes again (a new renderer) can have cards that the
            // page did not send yet.
            if (!base.has(key)) base.set(key, ids ?? []);
            if (remote) {
                lastToken.set(key, remote.token);
                if (ids && ids.join(',') !== remote.ids.join(',')) {
                    reloadCards(control);
                    unapplied.add(key);
                }
            }
        },
        check: (key) => push(key),
        equal(key) {
            const ids = cardIds(scope, key);
            const remote = ids && roomList(key);
            return !remote || ids.join(',') === remote.ids.join(',');
        },
        read: (control, key) => ({ value: cardIds(scope, key) }),
        pause(ms) {
            cardsPausedUntil = Date.now() + ms;
            setTimeout(() => {
                if (ctx.state.destroyed) return;
                const held = [...heldCards];
                heldCards.clear();
                for (const key of held) apply(key);
            }, ms + 50);
        },
        /**
         * After a save of the entry: gives the local user's draft the entry's saved card lists, and puts
         * those IDs in the room. Craft gives changed card copies and other members' new cards new IDs
         * when it saves, so the room's old IDs are then wrong. Each member does this.
         *
         * `cards` (from the `saved` message): for each field ID, the cards that the save replaced (old
         * ID → new ID). The server deletes only those, and keeps the local user's cards that the save
         * did not see (`kept`). A field without a list (the message was too large) loses no card.
         */
        async rebase(cards) {
            if (session.context.kind !== 'entry' || scope !== PAGE_SCOPE) return;
            const lists = [...controls].filter(([, control]) => control.kind === 'cards');
            // The page's lists before the save, read now: a reload can change them.
            const pages = new Map(lists.map(([key]) => [key, (cardIds(scope, key) ?? []).map(Number)]));
            for (const [key] of lists) rebasing.add(key);
            for (const [key, control] of lists) {
                try {
                    // After an adopt that is still on its way: it would bring back the old list.
                    await adopting.get(key)?.catch(() => {});
                    const replaced = cards?.[control.control?.props?.manager?.fieldId] ?? {};
                    const result = await postCards('rebase', control, { replaced, ids: pages.get(key) });
                    if (ctx.state.destroyed || !result) continue;
                    const ids = result.ids.map(String);
                    const kept = new Map((result.kept ?? []).map((id) => [String(id), result.copies?.[id] == null ? null : String(result.copies[id])]));
                    if (kept.size) keptCards.set(key, { ids: kept, order: ids, until: Date.now() + KEPT_TIME });
                    else keptCards.delete(key);
                    base.set(key, ids);
                    own.delete(key);
                    unapplied.delete(key);
                    sendList(key, ids);
                    reloadCards(control);
                } catch (error) {
                    // One list that fails (a broken answer) must not stop the others.
                    console.warn('[multiplayer] Cannot rebase the card list', control.path.join('.'), error);
                } finally {
                    rebasing.delete(key);
                    if (heldCards.delete(key)) apply(key);
                }
            }
        },
        destroy() {
            unpatch?.();
            structures.unobserve(onStructures);
            document.removeEventListener('pointerdown', onActivity, true);
            document.removeEventListener('keydown', onActivity, true);
            document.removeEventListener('submit', onActivity, true);
        },
    };
}
