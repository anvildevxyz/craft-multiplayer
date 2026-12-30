// Blocks: the structure of a Matrix field (inline view) as a CRDT.
//
// The model of one field is a Y.Map: entry uid → Y.Map {
//   t  the entry type handle
//   e  enabled
//   s  enabled for the site
//   o  order key: a fractional index, so that a move changes only the moved entry
//   v  a snapshot of the entry when it was added ({ title, fields }), for clients that get it later
// }
//
// The order is the entries sorted by (o, uid). Two users who move different blocks both keep their
// move. Two users who move the same block: the last move wins, and the block is never there twice
// (a delete and insert in a Y.Array could duplicate it). A delete removes the entry's map, so it wins
// over a concurrent move or status change of that entry.
//
// Two adds at the same place at the same time get the same key. An entry put between them later gives
// the second one a new key too (writeLocal), so a concurrent move of that block can be lost: the last
// write of its key wins (docs/limitations.md).

import * as Y from 'yjs';

const DIGITS = '0123456789abcdefghijklmnopqrstuvwxyz';
const BASE = DIGITS.length;

/**
 * A key between a and b (a < b). null for a is the start, null for b is the end. The keys compare as
 * strings. A key never ends with '0', so that there is always room between two keys.
 *
 * A key is a fraction in base 36 (the digits after the point). An add at the start or at the end takes
 * the next number of the same length, not the middle. When a length has no numbers left, the key gets
 * twice as long. So many adds at one end make the keys only a little longer (8 digits for 1.6 million
 * adds). An add between two keys takes the middle.
 */
export function keyBetween(a, b) {
    const lo = a || null;
    const hi = b || null;
    for (const key of [lo, hi]) if (key !== null && !/^[0-9a-z]+$/.test(key)) throw new Error(`keyBetween: "${key}" is not a key`);
    if (lo !== null && hi !== null && lo >= hi) throw new Error(`keyBetween: "${a}" is not below "${b}"`);
    if (lo === null && hi === null) return DIGITS[BASE / 2];
    if (hi === null) return after(lo);
    if (lo === null) return before(hi);
    return middle(lo, hi);
}

/** The key after a, for an add at the end. */
function after(a) {
    const digits = [...a].map((ch) => DIGITS.indexOf(ch));
    // Add 1 to the last digit, and carry. A '0' at the end is not a key: add 1 again.
    do {
        let i = digits.length - 1;
        while (i >= 0 && digits[i] === BASE - 1) digits[i--] = 0;
        // All digits are 'z': no number of this length is left.
        if (i < 0) return a + '0'.repeat(a.length - 1) + '1';
        digits[i]++;
    } while (digits.at(-1) === 0);
    return digits.map((d) => DIGITS[d]).join('');
}

/** The key before b, for an add at the start. */
function before(b) {
    const digits = [...b].map((ch) => DIGITS.indexOf(ch));
    // Subtract 1 from the last digit, and borrow. A '0' at the end is not a key: subtract 1 again.
    do {
        let i = digits.length - 1;
        while (i >= 0 && digits[i] === 0) digits[i--] = BASE - 1;
        if (i >= 0) digits[i]--;
        // b was the smallest number of its length (0…01): go below it with twice the length.
        if (i < 0 || digits.every((d) => d === 0)) return '0'.repeat(b.length) + DIGITS[BASE - 1].repeat(b.length);
    } while (digits.at(-1) === 0);
    return digits.map((d) => DIGITS[d]).join('');
}

/** The key in the middle between a and b (a < b). */
function middle(a, b) {
    let hi = b;
    let out = '';
    // a < b, and b does not end with '0': the loop ends within a.length + 2 digits.
    for (let i = 0; i <= Math.max(a.length, b.length) + 1; i++) {
        const dl = i < a.length ? DIGITS.indexOf(a[i]) : 0;
        const dh = hi === null ? BASE : i < hi.length ? DIGITS.indexOf(hi[i]) : 0;
        if (dh - dl >= 2) return out + DIGITS[Math.floor((dl + dh) / 2)];
        if (dh - dl === 1) {
            // No digit between: take the lower one. Anything after it is below hi.
            out += DIGITS[dl];
            hi = null;
            continue;
        }
        out += DIGITS[dl];
    }
    throw new Error(`keyBetween: no key between "${a}" and "${b}"`);
}

const compare = ([ua, ka], [ub, kb]) => (ka < kb ? -1 : ka > kb ? 1 : ua < ub ? -1 : ua > ub ? 1 : 0);

/**
 * The uids of a model in order. Any member writes the uids: `__proto__` is no entry, because as a key of
 * a plain object it sets the prototype of the object.
 */
export function orderOf(model) {
    return [...model.entries()]
        .filter(([uid, item]) => item instanceof Y.Map && uid !== '__proto__')
        .map(([uid, item]) => [uid, item.get('o') ?? ''])
        .sort(compare)
        .map(([uid]) => uid);
}

/** The model as plain data: { order, items: { uid: { t, e, s, v } } }. */
export function readModel(model) {
    const order = orderOf(model);
    const items = {};
    for (const uid of order) {
        const item = model.get(uid);
        items[uid] = { t: item.get('t'), e: item.get('e'), s: item.get('s'), v: item.get('v') };
    }
    return { order, items };
}

/** The positions in `ranks` that form a longest increasing run, as a set of indexes. */
function longestIncreasing(ranks) {
    const n = ranks.length;
    const length = new Array(n).fill(1);
    const previous = new Array(n).fill(-1);
    let best = -1;
    for (let i = 0; i < n; i++) {
        for (let j = 0; j < i; j++) {
            if (ranks[j] < ranks[i] && length[j] + 1 > length[i]) {
                length[i] = length[j] + 1;
                previous[i] = j;
            }
        }
        if (best < 0 || length[i] > length[best]) best = i;
    }
    const keep = new Set();
    for (let i = best; i >= 0; i = previous[i]) keep.add(i);
    return keep;
}

/**
 * The Yjs client that wrote the current value of a key of a Y.Map, or undefined when the map lacks the
 * key. It reads `_map`, which is not public API of Yjs: tests/unit/blocks.test.mjs checks it.
 */
export const writerOf = (map, key) => (map instanceof Y.Map && map.has(key) ? map._map.get(key)?.id.client : undefined);

const statusOf = (entry) => ({ t: entry?.type ?? null, e: entry?.enabled ?? true, s: entry?.enabledForSite ?? true });

/**
 * Writes a local Matrix value into the model: adds, deletes, moves and status changes. Call it in a
 * transaction.
 *
 *   value  the local value: { sortOrder: [uid], entries: { uid: { type, enabled, enabledForSite, title, fields } } }
 *   seen   the uids this client had after its last sync. Only those can be deleted: a uid in the model
 *          that the client never had is a remote add that it did not apply yet.
 *   hint   the uid of the block the user acted on, or null. A swap of two neighbors does not tell which
 *          one moved; if the hint can count as moved at no extra cost, it does. So a concurrent move of
 *          another block keeps its intent.
 */
export function writeLocal(model, value, seen, hint = null) {
    const entries = value?.entries ?? {};
    const order = (value?.sortOrder ?? Object.keys(entries)).filter((uid) => entries[uid]);
    const local = new Set(order);

    for (const uid of seen) if (!local.has(uid) && model.has(uid)) model.delete(uid);

    // Keep the longest run of entries that are already in model order; every other entry is new or moved.
    const modelOrder = orderOf(model);
    const rank = new Map(modelOrder.map((uid, i) => [uid, i]));
    const existing = order.filter((uid) => rank.has(uid));
    const keepIndexes = longestIncreasing(existing.map((uid) => rank.get(uid)));
    let stable = new Set(existing.filter((_, i) => keepIndexes.has(i)));
    if (hint !== null && stable.has(hint)) {
        const others = existing.filter((uid) => uid !== hint);
        const without = longestIncreasing(others.map((uid) => rank.get(uid)));
        if (without.size === stable.size) stable = new Set(others.filter((_, i) => without.has(i)));
    }

    const keyOf = (uid) => model.get(uid)?.get('o') ?? null;
    // The first stable key after position i that is above `low`. `low` and i only grow from call to
    // call, so the search goes on from where the last one stopped.
    let cursor = 0;
    const nextAbove = (i, low) => {
        for (cursor = Math.max(cursor, i + 1); cursor < order.length; cursor++) {
            const key = stable.has(order[cursor]) ? keyOf(order[cursor]) : null;
            if (key !== null && (low === null || key > low)) return key;
        }
        return null;
    };
    // Remote entries that this client has not applied sit between the local ones. A new key must stay
    // below the next stable key, and above the previous one. Two adds at the same time can get the same
    // key: a stable entry keeps a tie with the stable entry before it (the uid orders them), but a stable
    // key below the previous key (a new key between the two) gets a new key too. leaves.js (rowIds) gives
    // each tied table row a new key at once: a row has no move that a new key could undo.
    let previous = null;
    order.forEach((uid, i) => {
        const entry = entries[uid];
        const status = statusOf(entry);
        let item = model.get(uid);
        // The client had this entry, and the model does not have it: another client deleted it, and this
        // client did not apply that yet. Do not add it again.
        if (!item && seen.has(uid)) return;
        const own = stable.has(uid) ? keyOf(uid) : null;
        if (own !== null && (previous === null || own >= previous)) {
            previous = own;
        } else {
            const key = keyBetween(previous, nextAbove(i, previous));
            if (!item) {
                item = new Y.Map();
                model.set(uid, item);
            }
            item.set('o', key);
            previous = key;
        }
        if (item.get('t') !== status.t) item.set('t', status.t);
        if (item.get('e') !== status.e) item.set('e', status.e);
        if (item.get('s') !== status.s) item.set('s', status.s);
        const snapshot = item.get('v');
        if (entry?.fields && !snapshot?.fields) item.set('v', { title: entry.title ?? null, fields: entry.fields });
    });
}

/**
 * Builds the value to show from the model, with the local values of known entries (their fields sync on
 * their own paths). `complete(uid, entry)` may fill an entry that has no fields yet.
 */
export function buildValue(model, local, complete = (_, entry) => entry) {
    const { order, items } = readModel(model);
    const entries = {};
    for (const uid of order) {
        const item = items[uid];
        const mine = local?.entries?.[uid];
        const base = mine ?? { title: item.v?.title ?? null, fields: item.v?.fields, collapsed: false };
        const entry = { ...base, type: item.t ?? mine?.type, enabled: item.e ?? true, enabledForSite: item.s ?? true };
        if (entry.fields === undefined) delete entry.fields;
        entries[uid] = complete(uid, entry) ?? entry;
    }
    return { ...(local ?? {}), sortOrder: order, entries };
}
