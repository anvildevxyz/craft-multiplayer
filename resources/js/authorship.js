// Authorship: which member wrote which text in this session.
//
// Each Yjs item has the client ID of the tab that wrote it. The shared map 'authors' gives the user of
// each client ID: clientId → { u: user ID, x: [[from, to], ...], m: [[from, to, client, clock], ...] }.
// A client writes only its own entry.
//   - `x`: the clock ranges of the client's writes that have no author: stored content that it put
//     into the room (the seed, the fill of a slideout, stored values, the CKEditor binding's
//     post-fixes). These are the local transactions inside unauthored(fn), those that
//     isStored(origin) names, and the text of a NO_AUTHOR transaction that is not a copy. Text
//     without an author has no color.
//   - `m`: maps the clock ranges of copies to the clocks of their originals. A copy has the author of
//     its original. Yjs cannot move text, so a move writes a copy: the CKEditor binding writes the
//     text of a split or joined block again, and an undo or a redo writes a copy of deleted text (Yjs
//     sets `redone` on the original). New text of a local transaction that equals text that it
//     deleted (at least MIN_MOVED characters, or any length with NO_AUTHOR) is such a copy.
//
// An entry counts only when its user is the user that the server sets for the client in the awareness
// (presence data): a member cannot name another user. The copies (`m`) are not checked: a changed
// client can name its own text a copy of the text of another member. The colors are a help, not proof
// (docs/limitations.md).
//
// A page keeps the users that it saw, so the text of a member who left keeps its color. Session
// storage gives the earlier tabs of this page's own user (cp.js). Authorship ends with the session.

import * as Y from 'yjs';

const AUTHORS = 'authors';

/**
 * The meta key of a local transaction that only moves text (transaction.meta): its new text is a copy
 * of the text that it deleted, and the rest has no author. The CKEditor binding sets it for a user's
 * batch that only splits, joins or moves blocks (binding.js).
 */
export const NO_AUTHOR = 'multiplayer:noAuthor';

// Copies of copies, when a copy's original was not known as a copy yet. Deeper chains have no author.
const MAX_COPIES = 8;
// The shortest new text that counts as a copy of deleted text in a user's edit: a shorter match is
// more probably text that the user typed.
const MIN_MOVED = 3;
// The deleted text has this between runs whose clocks do not follow each other: no match goes across.
const SEP = '\u0000';
const GRAM = 3;

const tuples = (list, size) => Array.isArray(list) && list.every((range) => Array.isArray(range) && range.length === size && range.every(Number.isInteger));

// The cuts of each entry object, in clock order: [from, to] without an author, [from, to, client, clock]
// a copy. Null for an entry that is not valid: another member wrote it, so it can be anything.
const cutsCache = new WeakMap();
function cutsOf(entry) {
    if (entry == null || typeof entry !== 'object') return null;
    if (!cutsCache.has(entry)) {
        const valid = (typeof entry.u === 'string' || typeof entry.u === 'number') && tuples(entry.x, 2) && (entry.m === undefined || tuples(entry.m, 4));
        cutsCache.set(entry, valid ? [...entry.x, ...(entry.m ?? [])].sort((p, q) => p[0] - q[0]) : null);
    }
    return cutsCache.get(entry);
}

/**
 * The authors of a clock range of a client: [{ from, to, userId }] in the client's clocks. The range
 * outside the client's ranges without an author is the client's user, when that user is confirmed;
 * a copy (m) has the authors of its original.
 *
 *   authors   Y.Map (or Map) clientId → { u, x, m }
 *   userOf    clientId → the confirmed user ID of the client, or null
 */
function clockAuthors(authors, userOf, client, from, to, depth = 0) {
    const entry = authors.get(String(client));
    const cuts = cutsOf(entry);
    if (depth > MAX_COPIES || !cuts || userOf(client) !== String(entry.u)) return [];
    const userId = String(entry.u);
    const out = [];
    let start = from;
    for (const [a0, b0, copyOf, clock] of cuts) {
        if (b0 <= start) continue;
        if (a0 >= to) break;
        if (a0 > start) out.push({ from: start, to: a0, userId });
        const a = Math.max(a0, start);
        const b = Math.min(b0, to);
        if (copyOf !== undefined) {
            // A copy: the authors of the original, moved to the copy's clocks.
            const shift = clock - a0;
            for (const part of clockAuthors(authors, userOf, copyOf, a + shift, b + shift, depth + 1)) out.push({ from: part.from - shift, to: part.to - shift, userId: part.userId });
        }
        start = Math.max(start, b);
    }
    if (start < to) out.push({ from: start, to, userId });
    return out;
}

/**
 * The author ranges of a Y.Text: [{ from, to, userId }], in text indexes, in order. Next ranges of the
 * same user are one range.
 */
export function authorRanges(ytext, authors, userOf) {
    const out = [];
    let index = 0;
    for (let item = ytext._start; item; item = item.right) {
        if (item.deleted || !item.countable) continue;
        const { client, clock } = item.id;
        for (const part of clockAuthors(authors, userOf, client, clock, clock + item.length)) {
            const from = index + part.from - clock;
            const last = out.at(-1);
            if (last && last.to === from && last.userId === part.userId) last.to = from + part.to - part.from;
            else out.push({ from, to: from + part.to - part.from, userId: part.userId });
        }
        index += item.length;
    }
    return out;
}

/**
 * The text that a local transaction deleted: { text, runs }, runs [{ at, client, clock }] where `at` is
 * the index of the run's first character in `text`. Text that the transaction wrote and deleted
 * (own clocks from `from`) is left out.
 */
function deletedText(doc, transaction, from) {
    let text = '';
    const runs = [];
    for (const [client, ranges] of transaction.deleteSet.clients) {
        const structs = doc.store.clients.get(client);
        if (!structs) continue;
        for (const { clock, len } of ranges) {
            for (let i = Y.findIndexSS(structs, clock); i < structs.length && structs[i].id.clock < clock + len; i++) {
                const item = structs[i];
                if (!(item.content instanceof Y.ContentString)) continue;
                const a = Math.max(clock, item.id.clock);
                const b = Math.min(clock + len, item.id.clock + item.length);
                if (client === doc.clientID && b > from) continue;
                const last = runs.at(-1);
                if (!last || last.client !== client || last.clock + (text.length - last.at) !== a) {
                    text += SEP;
                    runs.push({ at: text.length, client, clock: a });
                }
                text += item.content.str.slice(a - item.id.clock, b - item.id.clock);
            }
        }
    }
    return { text, runs };
}

/**
 * The copies in a local transaction: [[from, to, client, clock]], the parts of its new text (own clocks
 * from..to) that are the same as text that it deleted, at least `min` characters long.
 */
function movedCopies(doc, transaction, from, to, min) {
    const { text, runs } = deletedText(doc, transaction, from);
    if (!text) return [];
    // The first GRAM characters of each place in the deleted text: a fast no for most typed text.
    const grams = new Set();
    for (let i = 0; i + GRAM <= text.length; i++) grams.add(text.slice(i, i + GRAM));
    const out = [];
    const structs = doc.store.clients.get(doc.clientID) ?? [];
    for (let i = Y.findIndexSS(structs, from); i < structs.length && structs[i].id.clock < to; i++) {
        const item = structs[i];
        if (item.deleted || !(item.content instanceof Y.ContentString)) continue;
        const start = Math.max(from, item.id.clock);
        const str = item.content.str.slice(start - item.id.clock, Math.min(to, item.id.clock + item.length) - item.id.clock);
        let p = 0;
        while (p < str.length) {
            // The longest part from p that the deleted text has (each start of a found part is found).
            let lo = 0;
            let hi = grams.has(str.slice(p, p + GRAM)) ? str.length - p : Math.min(GRAM - 1, str.length - p);
            if (hi >= min && text.includes(str.slice(p, p + hi))) lo = hi;
            while (lo < hi) {
                const mid = Math.ceil((lo + hi) / 2);
                if (text.includes(str.slice(p, p + mid))) lo = mid;
                else hi = mid - 1;
            }
            if (lo >= min) {
                const at = text.indexOf(str.slice(p, p + lo));
                const run = runs.findLast((r) => r.at <= at);
                out.push([start + p, start + p + lo, run.client, run.clock + at - run.at]);
                p += lo;
            } else {
                p += 1;
            }
        }
    }
    return out;
}

/**
 * The authorship of a session.
 *
 *   doc            the session's Y.Doc
 *   user           this page's user { id, name }
 *   remote()       the awareness states of the other clients: clientId → { user }
 *   textOf(key)    the Y.Text of a field key (policy.js), or null: only ranges() uses it
 *   isStored(origin)  tells if a local transaction of this origin writes stored content
 *   ownClients     the client IDs of this user's earlier tabs in the room (a reload, an idle rejoin)
 *
 * Returns:
 *   rangesOf(ytext)      the author ranges of a Y.Text: [{ from, to, userId }]
 *   ranges(fieldKey)     the same, for the field key of a plain text field (for the tests)
 *   version()            a number that grows when the authors map or the confirmed users change (not on
 *                        a text change)
 *   nameOf(userId)       the name of an author, or null
 *   people()             the users that the session knows, this page's user first: [{ id, name }]. Each
 *                        one can be an author; a member who left stays
 *   unauthored(fn)       runs fn: its writes have no author
 *   trackUndo(manager)   the copies that a Y.UndoManager writes get the authors of their originals
 *                        (the manager's destroy() ends it)
 *   confirm()            takes the users of the awareness states now (on each awareness message)
 *   observe(fn)          fn runs when the authors can have changed; returns a function that ends it
 *   destroy()
 */
export function createAuthorship({ doc, user, remote, textOf = () => null, isStored = () => false, ownClients = [] }) {
    const authors = doc.getMap(AUTHORS);
    const own = String(doc.clientID);
    const userId = String(user.id);
    // This client's ranges without an author, and its copies (the value of its entry).
    const x = [];
    const m = [];
    // Confirmed users: clientId → user ID. The first user that the server set for a client stays.
    const confirmed = new Map([doc.clientID, ...ownClients].map((clientId) => [clientId, userId]));
    const names = new Map([[userId, user.name ?? null]]);
    // The ranges of a Y.Text are kept until the text, the authors map or the confirmed users change.
    let version = 0;
    const textVersions = new WeakMap();
    const cache = new WeakMap();
    let depth = 0;
    let flushQueued = false;

    // The entry's own write takes one clock, which goes into its range: then the next range joins it
    // when nothing came between.
    function writeEntry() {
        flushQueued = false;
        const clock = Y.getState(doc.store, doc.clientID);
        addRange(clock, clock + 1);
        authors.set(own, { u: userId, x: x.map((range) => [...range]), m: m.map((range) => [...range]) });
    }
    function queueWrite() {
        // One entry write for all the changes of this task.
        if (flushQueued) return;
        flushQueued = true;
        queueMicrotask(writeEntry);
    }
    function addRange(from, to) {
        const last = x.at(-1);
        if (last && last[1] >= from) last[1] = Math.max(last[1], to);
        else x.push([from, to]);
    }
    /**
     * Own clocks from..to are a copy of the client's text from `clock`. A copy of a copy points at the
     * first original (the copies that the client's entry has now): text that members move many times
     * keeps a short chain.
     */
    function addCopy(from, to, client, clock) {
        const copies = client === doc.clientID ? m : (cutsOf(authors.get(String(client))) ?? []).filter((cut) => cut.length === 4);
        const end = clock + to - from;
        let at = clock;
        for (const [a, b, c, k] of copies.filter(([a, b]) => b > clock && a < end).sort((p, q) => p[0] - q[0])) {
            const s = Math.max(a, at);
            const e = Math.min(b, end);
            pushCopy(from + at - clock, from + s - clock, client, at);
            pushCopy(from + s - clock, from + e - clock, c, k + s - a);
            at = e;
        }
        pushCopy(from + at - clock, to, client, at);
    }
    function pushCopy(from, to, client, clock) {
        if (to <= from) return;
        const last = m.at(-1);
        if (last && last[1] === from && last[2] === client && last[3] + last[1] - last[0] === clock) last[1] = to;
        else m.push([from, to, client, clock]);
    }
    writeEntry();

    const onTransaction = (transaction) => {
        for (const type of transaction.changed.keys()) textVersions.set(type, (textVersions.get(type) ?? 0) + 1);
        if (transaction.changed.has(authors)) version++;
        if (!transaction.local) return;
        const from = transaction.beforeState.get(doc.clientID) ?? 0;
        const to = transaction.afterState.get(doc.clientID) ?? 0;
        if (to <= from) return;
        if (depth > 0 || isStored(transaction.origin)) {
            addRange(from, to);
            queueWrite();
            return;
        }
        const moved = transaction.meta.get(NO_AUTHOR) === true;
        if (!moved && transaction.deleteSet.clients.size === 0) return;
        const copies = movedCopies(doc, transaction, from, to, moved ? 1 : MIN_MOVED);
        for (const copy of copies) addCopy(...copy);
        if (moved) {
            // The rest has no author: the binding's new elements, text that it could not match.
            let at = from;
            for (const [a, b] of copies) {
                if (a > at) addRange(at, a);
                at = b;
            }
            if (at < to) addRange(at, to);
        }
        if (copies.length || moved) queueWrite();
    };
    doc.on('afterTransaction', onTransaction);

    /** Confirms the users of clients that the awareness has now. */
    function confirm() {
        for (const [clientId, state] of remote()) {
            const id = state.user?.id;
            if (id == null) continue;
            if (!confirmed.has(clientId)) {
                confirmed.set(clientId, String(id));
                version++;
            }
            if (confirmed.get(clientId) === String(id) && state.user.name && names.get(String(id)) !== state.user.name) {
                names.set(String(id), state.user.name);
            }
        }
    }
    const userOf = (clientId) => confirmed.get(clientId) ?? null;

    function rangesOf(ytext) {
        confirm();
        const key = `${version}:${textVersions.get(ytext) ?? 0}`;
        const kept = cache.get(ytext);
        if (kept?.key === key) return kept.ranges;
        const ranges = authorRanges(ytext, authors, userOf);
        cache.set(ytext, { key, ranges });
        return ranges;
    }

    return {
        rangesOf,
        version: () => version,
        ranges(key) {
            const ytext = textOf(key);
            return ytext ? rangesOf(ytext) : [];
        },
        nameOf: (id) => names.get(String(id)) ?? null,
        people: () => [...names].map(([id, name]) => ({ id, name })),
        confirm,
        unauthored(fn) {
            depth++;
            try {
                return fn();
            } finally {
                depth--;
            }
        },
        trackUndo(manager) {
            // The originals of the restored text have `redone`: the ID of their copy.
            const onPopped = ({ stackItem }) => {
                doc.transact((transaction) =>
                    Y.iterateDeletedStructs(transaction, stackItem.deletions, (struct) => {
                        const copy = struct.redone;
                        if (!copy || copy.client !== doc.clientID) return;
                        addCopy(copy.clock, copy.clock + struct.length, struct.id.client, struct.id.clock);
                    }),
                );
                queueWrite();
            };
            manager.on('stack-item-popped', onPopped);
        },
        observe(fn) {
            authors.observe(fn);
            return () => authors.unobserve(fn);
        },
        destroy() {
            doc.off('afterTransaction', onTransaction);
        },
    };
}

/** The authorship of a session without author colors (the admin turned them off). */
export const NO_AUTHORSHIP = {
    rangesOf: () => [],
    version: () => 0,
    ranges: () => [],
    nameOf: () => null,
    people: () => [],
    confirm() {},
    unauthored: (fn) => fn(),
    trackUndo() {},
    observe: () => () => {},
    destroy() {},
};
