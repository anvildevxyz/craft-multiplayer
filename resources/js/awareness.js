// Awareness: who edits where. Each client sends its user and its selection in the focused field.
// Other clients draw a caret with a name tag and a selection highlight over their editors.
//
// Message (whisper, through transport.whisper):
//   aw { u: { id, name }, s: { f, a, h } | { p, sc, a?, h? } | null, o: [scope], lk?, ts?, hidden?, bye? }
//     f   CKEditor field path, for example "fields.richBody" (in a slideout: "element:269|fields.richBody")
//     p   other field: the JSON of its control path, for example '["fields","subtitle"]' (fields.js)
//     sc  the scope of that field: 'page', or 'element:{id}' for a slideout (fields.js)
//     o   the scopes this client has open, so that each scope has its own leader
//     lk  the locks that this client holds: [{ k, sc, kind, since, until? }] (locks.js)
//     ts  the sender's clock (Date.now()) with `lk`: the receiver keeps the difference to its own clock
//         (`offset`), so that it reads the times of a lock in its own clock
//     hidden  true while the tab is hidden (document.hidden): a hidden tab does not lead
//     bye true when the client leaves the room: its state goes at once
//     u   counts only on a transport without sender IDs: else the user comes from the server (userOf())
//     a,h anchor and head of the selection as encoded Yjs relative positions (base64), so that
//         a caret stays at the same character while other users edit before it.

import * as Y from 'yjs';
import { colorOf } from './avatars.js';
import { t } from './i18n.js';
import { fromBase64, toBase64 } from './bytes.js';

// A state goes out when it did not change for SEND_EVERY ms, and after SEND_LATEST ms when it changes all
// the time (typing, a drag). The channel can have a rate limit that the updates share: a state for each
// keystroke would take their places.
const SEND_EVERY = 60;
const SEND_LATEST = 300;
// Each client sends its state this often. Chrome runs the timers of a tab that is hidden for more than
// 5 minutes only once a minute, so a state expires only after 90 s without any message from its client
// (an update, a beat, a sync or an awareness state): the expiry is longer than the slowest heartbeat.
const HEARTBEAT = 15000;
const EXPIRE = 90000;
// A field that Yjs lacks at the join waits this long for the seed's content. Then the page leader fills
// it: the seed can have left, or its form does not have the field.
export const JOIN_FALLBACK = 5000;

const encode = (relative) => (relative ? toBase64(Y.encodeRelativePosition(relative)) : null);
const decode = (text) => {
    try {
        return text ? Y.decodeRelativePosition(fromBase64(text)) : null;
    } catch {
        return null;
    }
};

// A user's name, or null when it is not known: the places that show it translate "Someone".
const nameOf = (name) => (name == null ? null : String(name));

const textOrNull = (value) => (typeof value === 'string' ? value : null);

/**
 * The selection of a member's message (`s`) when it has one of the two shapes of the file header, with
 * those fields only; else null. The renderers put its fields into selectors and field keys: a value of
 * another type would make them throw at each frame, for every member.
 */
function selectionOf(s) {
    if (!s || typeof s !== 'object') return null;
    const ends = { a: textOrNull(s.a), h: textOrNull(s.h) };
    if (typeof s.f === 'string' && s.f) return { f: s.f, ...ends };
    if (typeof s.p === 'string' && s.p && (s.sc === undefined || typeof s.sc === 'string')) return { p: s.p, sc: s.sc ?? 'page', ...ends };
    return null;
}

/** The open scopes of a member's message (`o`): its texts, or the page when it is no list. */
const scopesOf = (o) => (Array.isArray(o) ? o.filter((scope) => typeof scope === 'string') : ['page']);

/** The locks of a member's message (`lk`) that have a key and a scope. */
const locksOf = (lk) => (Array.isArray(lk) ? lk.filter((lock) => typeof lock?.k === 'string' && typeof lock.sc === 'string') : []);

/**
 * `page` is the document: its `hidden` flag and its `visibilitychange` event (the unit tests give a
 * fake one).
 */
export function createAwareness(session, transport, { page = document } = {}) {
    const user = { id: session.context.userId, name: nameOf(session.context.userName) };
    // Remote clients: clientId → { user, s, o, lk, offset, hidden, ready }
    const remote = new Map();
    // Tracked editors: editable → cleanup function
    const tracked = new Map();
    // Other renderers (fields.js, follow.js, editor-authors.js) get the remote states on each render.
    const renderers = new Set();
    let local = null;
    let scopes = ['page'];
    // The locks of this client, by scope (locks.js).
    const locks = new Map();
    const allLocks = () => [...locks.values()].flat();
    // Scopes that this client opened and that are still in their tie-break wait: scope → end time.
    const settling = new Map();
    let sendTimer = null;
    // When the state that waits for its send changed first.
    let changedAt = 0;
    let renderQueued = false;
    let destroyed = false;

    const hidden = () => page.hidden === true;
    const send = () => {
        const lk = allLocks();
        transport.whisper({ t: 'aw', u: user, s: local, o: scopes, ...(lk.length ? { lk, ts: Date.now() } : {}), ...(hidden() ? { hidden: true } : {}) });
    };

    /** Sends the state after a pause of SEND_EVERY ms, and SEND_LATEST ms after its first change at the latest. */
    function publish() {
        if (destroyed) return;
        const time = Date.now();
        if (sendTimer) clearTimeout(sendTimer);
        else changedAt = time;
        sendTimer = setTimeout(publishNow, Math.max(0, Math.min(SEND_EVERY, changedAt + SEND_LATEST - time)));
    }

    /** Sends the state at once: a hidden tab can run its timers only once a minute. */
    function publishNow() {
        if (destroyed) return;
        clearTimeout(sendTimer);
        sendTimer = null;
        send();
    }

    // A tab that is hidden or shown again tells the others at once: the leader can change (isLeader).
    page.addEventListener('visibilitychange', publishNow);

    // Any message from a client keeps its state, not only its awareness state: the transport records
    // when each client last sent a message (transport.lastSeen).
    const heartbeat = setInterval(() => {
        const now = Date.now();
        for (const id of remote.keys()) if (now - (transport.lastSeen(id) ?? 0) > EXPIRE) remote.delete(id);
        publish();
        render();
    }, HEARTBEAT);

    // The user of a remote client: the server's member data for the sender, so that a member cannot
    // show another user's name. Only a transport without a sender ID falls back to the message.
    function userOf(message) {
        if (message.sender == null) return { id: message.u?.id, name: nameOf(message.u?.name), short: null };
        const member = transport.members().find((m) => String(m.id) === message.sender);
        return { id: message.sender, name: nameOf(member?.name), short: nameOf(member?.short) };
    }

    transport.listen('aw', (message) => {
        if (message.bye) {
            remote.delete(message.c);
            warned.delete(message.c);
        } else {
            remote.set(message.c, {
                user: userOf(message),
                s: selectionOf(message.s),
                o: scopesOf(message.o),
                // A watcher changes nothing, so it holds no lock (locks.js).
                lk: transport.roleOf?.(message.sender) === 'watch' ? [] : locksOf(message.lk),
                offset: Number.isFinite(message.ts) ? Date.now() - message.ts : 0,
                hidden: message.hidden === true,
                ready: message.r === 1 || remote.get(message.c)?.ready === true,
            });
        }
        scheduleRender();
    });
    // A new client: tell it where this user is now.
    transport.listen('hello', publish);
    transport.listen('leaving', (member) => forgetUser(member.id));

    /** Removes the states of a user at once: they left, or the server revoked their access. */
    function forgetUser(userId) {
        for (const [id, state] of remote) if (String(state.user?.id) === String(userId)) remote.delete(id);
        scheduleRender();
    }

    /** Starts to follow the local selection of a bound editor. */
    function track(editable, entry) {
        if (tracked.has(editable)) return;
        const { editor, binding, field } = entry;
        const viewDocument = editor.editing.view.document;
        const selection = editor.model.document.selection;

        const update = () => {
            if (viewDocument.isFocused) {
                local = { f: field, a: encode(binding.toRelative(selection.anchor)), h: encode(binding.toRelative(selection.focus)) };
            } else if (local?.f === field) {
                local = null;
            }
            publish();
        };
        selection.on('change:range', update);
        viewDocument.on('change:isFocused', update);
        editor.editing.view.on('render', scheduleRender);

        tracked.set(editable, () => {
            selection.off('change:range', update);
            viewDocument.off('change:isFocused', update);
            editor.editing.view.off('render', scheduleRender);
            layerOf(editable, false)?.remove();
        });
        scheduleRender();
    }

    function untrack(editable) {
        tracked.get(editable)?.();
        tracked.delete(editable);
    }

    function scheduleRender() {
        if (renderQueued || destroyed) return;
        renderQueued = true;
        requestAnimationFrame(() => {
            renderQueued = false;
            render();
        });
    }

    // A drawing that fails does so again at each frame: one warning for each client or renderer.
    const warned = new Set();
    /** Runs one drawing. A member's state that it cannot draw must not stop the drawings after it. */
    function draw(key, fn) {
        try {
            fn();
        } catch (error) {
            if (warned.has(key)) return;
            warned.add(key);
            console.warn('[multiplayer] A presence drawing failed', error);
        }
    }

    // The last place of each drawn CKEditor caret, and the time when it came there (labelDelay()).
    const moved = new Map();

    function render() {
        if (destroyed) return;
        const drawn = new Set();
        for (const [editable, entry] of session.bindings) {
            if (!tracked.has(editable)) continue;
            const layer = layerOf(editable, true);
            if (!layer) continue;
            layer.replaceChildren();
            for (const [clientId, state] of remote) {
                if (state.s?.f !== entry.field) continue;
                draw(clientId, () => drawSelection(layer, entry, state, clientId, { editable, moved }));
                drawn.add(clientId);
            }
        }
        // A caret that comes back shows its name again.
        for (const clientId of [...moved.keys()]) if (!drawn.has(clientId)) moved.delete(clientId);
        for (const fn of renderers) draw(fn, () => fn(remote));
    }

    function states() {
        return [...remote.entries()].map(([clientId, state]) => ({ clientId, user: state.user, field: state.s?.f ?? state.s?.p ?? null }));
    }

    window.addEventListener('resize', scheduleRender);

    /**
     * Tells if this client is the leader: the client that does the work that one client must do for
     * all (post-fixes in binding.js, the fill of a slideout, the stored values after an outside change).
     * The candidates are this client and the ready clients that it has a state of; with `scope`, only
     * the clients that have that scope open. The leader is the visible candidate with the lowest Yjs
     * client ID. A hidden tab runs its timers late, so it leads only when all candidates are hidden.
     * `mayLead(userId)` leaves out the clients of other users: for the work on a field, only members
     * who may change it count (`leads()` in cp.js).
     */
    function isLeader(scope = null, mayLead = null) {
        // This client waits for the room's state: it cannot do the work yet.
        if (session.ready === false) return false;
        const me = session.doc.clientID;
        const mine = hidden();
        for (const [id, state] of remote) {
            // A client that is not ready cannot do the work either.
            if (!state.ready || (scope !== null && !state.o?.includes(scope))) continue;
            if (mayLead && !mayLead(state.user?.id)) continue;
            // A visible client ranks before a hidden one; in the same group, the lower client ID.
            if (state.hidden === mine ? id < me : !state.hidden) return false;
        }
        return true;
    }

    return {
        track,
        untrack,
        states,
        forgetUser,
        render,
        isLeader,
        /** Tells the room about this client now, for example when it is ready. */
        publish,
        /**
         * Sets the scopes this client has open (cp.js). A new scope is a tie-break: the room hears of it
         * at once, and this client does not fill the scope for `wait` ms (mayFill). Two members that open
         * the same slideout at the same time then know of each other before one of them fills it.
         */
        setScopes(list, wait = 0) {
            const next = [...new Set(list)].sort();
            for (const scope of settling.keys()) if (!next.includes(scope)) settling.delete(scope);
            if (next.join() === scopes.join()) return;
            const added = next.filter((scope) => !scopes.includes(scope));
            if (wait > 0) for (const scope of added) settling.set(scope, Date.now() + wait);
            scopes = next;
            if (added.length) publishNow();
            else publish();
        },
        /**
         * May this client fill the content that a scope lacks (a CKEditor field, a text, a Matrix
         * model)? One rule for the CKEditor fields (cp.js) and the form (fields.js):
         *   - At the join (`atJoin`: the field was on the page when this client became ready), only the
         *     seed fills the page, in the first JOIN_FALLBACK ms after `session.readyAt`. After that,
         *     only the page leader fills it: the seed left, or its form lacks the field.
         *   - After the join, and in a slideout: only the leader of the scope, and not during the
         *     tie-break wait of a scope that this client opened.
         * `mayLead` as in isLeader(). `scope` null is the page.
         */
        mayFill(scope = null, { atJoin = false, mayLead = null } = {}) {
            const page = scope === null || scope === 'page';
            if (atJoin && page && Date.now() - (session.readyAt ?? 0) < JOIN_FALLBACK) return session.seed;
            if ((settling.get(scope) ?? 0) > Date.now()) return false;
            settling.delete(scope);
            return isLeader(scope, mayLead);
        },
        /** Sets where this user is, for a field that is not a CKEditor field. */
        setLocal(state) {
            local = state;
            publish();
        },
        /** Sets the locks that this client holds in a scope (locks.js). */
        setLocks(scope, list) {
            const before = JSON.stringify(locks.get(scope) ?? []);
            if (list.length) locks.set(scope, list);
            else locks.delete(scope);
            if (JSON.stringify(list) !== before) publish();
        },
        /** Clears the local state when it matches. */
        clearLocal(matches) {
            if (!matches(local)) return;
            local = null;
            publish();
        },
        remote: () => remote,
        addRenderer(fn) {
            renderers.add(fn);
            scheduleRender();
        },
        removeRenderer(fn) {
            renderers.delete(fn);
            warned.delete(fn);
        },
        /** Draws again in the next frame: the carets, the marks and the other renderers. */
        scheduleRender,
        destroy() {
            destroyed = true;
            clearInterval(heartbeat);
            clearTimeout(sendTimer);
            window.removeEventListener('resize', scheduleRender);
            page.removeEventListener('visibilitychange', publishNow);
            transport.whisper({ t: 'aw', u: user, s: null, bye: true });
            for (const editable of [...tracked.keys()]) untrack(editable);
        },
    };
}

/**
 * The overlay of an editable: an absolutely positioned layer in the editor's main box. The carets
 * have 'mp-layer'; the author colors have their own (editor-authors.js).
 */
export function layerOf(editable, create, className = 'mp-layer') {
    const host = editable.parentElement;
    if (!host) return null;
    let layer = host.querySelector(`:scope > .${className}`);
    if (!layer && create) {
        if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
        layer = document.createElement('div');
        layer.className = className;
        layer.setAttribute('aria-hidden', 'true');
        host.append(layer);
    }
    return layer;
}

/** A DOM range for two model positions, or null when the view has no DOM for them. */
function domRange(editor, start, end) {
    try {
        const { mapper } = editor.editing;
        const converter = editor.editing.view.domConverter;
        const domStart = converter.viewPositionToDom(mapper.toViewPosition(start));
        const domEnd = converter.viewPositionToDom(mapper.toViewPosition(end));
        if (!domStart || !domEnd) return null;
        const range = document.createRange();
        range.setStart(domStart.parent, domStart.offset);
        range.setEnd(domEnd.parent, domEnd.offset);
        return range;
    } catch {
        return null;
    }
}

/** The rects of the text between two model positions, in viewport pixels (no empty ones). */
export const rangeRects = (editor, start, end) => [...(domRange(editor, start, end)?.getClientRects() ?? [])].filter((rect) => rect.width >= 1);

/** The rectangle of a caret at a model position. Empty blocks have no text rect, so use the block. */
function caretRect(editor, position) {
    const rect = domRange(editor, position, position)?.getClientRects()[0];
    if (rect && rect.height > 0) return rect;
    try {
        const viewBlock = editor.editing.mapper.toViewElement(position.parent);
        const domBlock = viewBlock && editor.editing.view.domConverter.mapViewToDom(viewBlock);
        if (!domBlock) return null;
        const box = domBlock.getBoundingClientRect();
        const style = getComputedStyle(domBlock);
        const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.4 || 20;
        return { left: box.left + (parseFloat(style.paddingLeft) || 0), top: box.top + (parseFloat(style.paddingTop) || 0), height: lineHeight };
    } catch {
        return null;
    }
}

// The name tag of a caret below the first line shows for this time after the caret moved, then it
// fades for LABEL_FADE (ms).
export const LABEL_TIME = 3000;
export const LABEL_FADE = 300;

/**
 * When the name tag of a caret fades: the delay from now (ms; negative when the fade started), or null
 * when the tag stays. A tag is above its caret. In the first line it covers no text, so it stays.
 * Below the first line it covers words of the line above, so it shows only for LABEL_TIME after the
 * caret came to its place. `moved` keeps the place and its time for each client.
 */
export function labelDelay(moved, clientId, place, firstLine, now = Date.now()) {
    let last = moved.get(clientId);
    if (last?.place !== place) moved.set(clientId, (last = { place, at: now }));
    return firstLine ? null : Math.max(-LABEL_FADE, LABEL_TIME - (now - last.at));
}

/** `editable` and the places of the carets (`moved`) are for the name tag. */
function drawSelection(layer, entry, state, clientId, { editable, moved }) {
    const { editor, binding } = entry;
    const anchor = binding.fromRelative(decode(state.s.a));
    const head = binding.fromRelative(decode(state.s.h));
    if (!anchor || !head) return;

    const origin = layer.parentElement.getBoundingClientRect();
    const color = colorOf(state.user?.id);
    const place = (el, left, top, width, height) => {
        el.style.left = `${left - origin.left}px`;
        el.style.top = `${top - origin.top}px`;
        if (width !== undefined) el.style.width = `${width}px`;
        if (height !== undefined) el.style.height = `${height}px`;
    };

    if (!anchor.isEqual(head)) {
        const [start, end] = anchor.isBefore(head) ? [anchor, head] : [head, anchor];
        for (const rect of rangeRects(editor, start, end)) {
            const box = document.createElement('div');
            box.className = 'mp-selection';
            box.style.background = color;
            place(box, rect.left, rect.top, rect.width, rect.height);
            layer.append(box);
        }
    }

    const rect = caretRect(editor, head);
    if (!rect) return;
    const caret = document.createElement('div');
    caret.className = 'mp-caret';
    caret.dataset.client = String(clientId);
    caret.dataset.user = String(state.user?.id ?? '');
    caret.style.background = color;
    place(caret, rect.left, rect.top, undefined, rect.height);
    const tag = document.createElement('span');
    tag.className = 'mp-caret__name';
    // The first name: a full name covers too much of the text around the caret.
    tag.textContent = state.user?.short ?? state.user?.name ?? t('Someone');
    tag.style.background = color;
    // The first line starts less than one line below the top of the editable.
    const delay = labelDelay(moved, clientId, `${state.s.f}|${state.s.h}`, rect.top - editable.getBoundingClientRect().top < rect.height);
    if (delay !== null) {
        tag.classList.add('mp-caret__name--timed');
        tag.style.animationDelay = `${delay}ms`;
    }
    caret.append(tag);
    layer.append(caret);
}
