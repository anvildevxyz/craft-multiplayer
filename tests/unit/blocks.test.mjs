// Unit test for the Matrix structure CRDT (resources/js/blocks.js): fractional keys, and two clients
// that change the structure at the same time.
// Run: node tests/unit/blocks.test.mjs

import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { keyBetween, orderOf, readModel, writeLocal, buildValue, writerOf } from '../../resources/js/blocks.js';

{
    const keys = [null];
    for (let i = 0; i < 40; i++) keys.push(keyBetween(keys.at(-1), null));
    for (let i = 2; i < keys.length; i++) assert.ok(keys[i - 1] < keys[i], `append: ${keys[i - 1]} < ${keys[i]}`);

    let lo = 'a';
    let hi = 'b';
    for (let i = 0; i < 60; i++) {
        const mid = keyBetween(lo, hi);
        assert.ok(lo < mid && mid < hi, `between: ${lo} < ${mid} < ${hi}`);
        assert.ok(!mid.endsWith('0'), `no trailing 0: ${mid}`);
        if (i % 2) lo = mid;
        else hi = mid;
    }
    assert.ok(keyBetween(null, '1') < '1');
    assert.ok(keyBetween('4z', '5') > '4z' && keyBetween('4z', '5') < '5');
    assert.ok(keyBetween('a', 'a1') > 'a' && keyBetween('a', 'a1') < 'a1');
    assert.throws(() => keyBetween('b', 'a'));
    assert.throws(() => keyBetween('a', 'a'));
}

// Many adds at one place: no throw, the order stays strict, and the keys at the ends stay short.
{
    const strict = (keys, label) => {
        for (let i = 1; i < keys.length; i++) assert.ok(keys[i - 1] < keys[i], `${label} ${i}: ${keys[i - 1]} < ${keys[i]}`);
        for (const key of keys) assert.ok(/^[0-9a-z]*[1-9a-z]$/.test(key), `${label}: valid key ${key}`);
    };
    const appends = [keyBetween(null, null)];
    for (let i = 0; i < 5000; i++) appends.push(keyBetween(appends.at(-1), null));
    strict(appends, 'append');
    assert.ok(appends.at(-1).length <= 8, `appends stay short: ${appends.at(-1)}`);

    const prepends = [keyBetween(null, null)];
    for (let i = 0; i < 5000; i++) prepends.unshift(keyBetween(null, prepends[0]));
    strict(prepends, 'prepend');
    assert.ok(prepends[0].length <= 8, `prepends stay short: ${prepends[0]}`);

    // Inserts directly after the same block: each new key is between the block and the last insert.
    const block = keyBetween(null, null);
    const inserts = [keyBetween(block, null)];
    for (let i = 0; i < 5000; i++) inserts.unshift(keyBetween(block, inserts[0]));
    strict([block, ...inserts], 'insert after one block');

    // An empty key and keys at the ends of the range work as bounds.
    assert.equal(keyBetween('', null), keyBetween(null, null));
    assert.ok(keyBetween('zzzz', null) > 'zzzz');
    assert.ok(keyBetween(null, '0001') < '0001' && keyBetween(null, '0001') > '');
}

// A new model from a value with 2,000 entries.
{
    const doc = new Y.Doc();
    const model = doc.getMap('blocks').set('m', new Y.Map());
    const uids = Array.from({ length: 2000 }, (_, i) => `u${i}`);
    const big = { sortOrder: uids, entries: Object.fromEntries(uids.map((uid) => [uid, { type: 'textBlock', enabled: true, enabledForSite: true, title: null, fields: {} }])) };
    doc.transact(() => writeLocal(model, big, new Set()));
    assert.deepEqual(orderOf(model), uids, 'the order of 2,000 entries');
    assert.deepEqual(buildValue(model, big).sortOrder, uids);
}

/** A client: its own Y.Doc, a local Matrix value, and the uids it saw at its last sync. */
function client() {
    const doc = new Y.Doc();
    const model = doc.getMap('blocks').get('m') ?? null;
    return { doc, value: null, seen: new Set(), model };
}
const modelOf = (c) => c.doc.getMap('blocks').get('m');

/** Sends all updates both ways. */
function sync(a, b) {
    Y.applyUpdate(b.doc, Y.encodeStateAsUpdate(a.doc, Y.encodeStateVector(b.doc)));
    Y.applyUpdate(a.doc, Y.encodeStateAsUpdate(b.doc, Y.encodeStateVector(a.doc)));
}

/** The client applies the model to its local value, as applyBlocks does. */
function apply(c) {
    c.value = buildValue(modelOf(c), c.value);
    c.seen = new Set(c.value.sortOrder);
}

/** The client writes its local value into the model, as pushBlocks does. */
function push(c, hint = null) {
    c.doc.transact(() => {
        if (!c.doc.getMap('blocks').has('m')) c.doc.getMap('blocks').set('m', new Y.Map());
        writeLocal(modelOf(c), c.value, c.seen, hint);
    });
    c.seen = new Set(c.value.sortOrder);
}

const entry = (text) => ({ type: 'textBlock', enabled: true, enabledForSite: true, title: null, fields: { blockText: text } });
const value = (uids) => ({ sortOrder: uids, entries: Object.fromEntries(uids.map((uid) => [uid, entry(uid)])) });
const move = (c, uid, index) => {
    const order = c.value.sortOrder.filter((u) => u !== uid);
    order.splice(index, 0, uid);
    c.value = { ...c.value, sortOrder: order };
};
const add = (c, uid, index) => {
    const order = [...c.value.sortOrder];
    order.splice(index, 0, uid);
    c.value = { ...c.value, sortOrder: order, entries: { ...c.value.entries, [uid]: entry(uid) } };
};
const remove = (c, uid) => {
    const entries = { ...c.value.entries };
    delete entries[uid];
    c.value = { ...c.value, sortOrder: c.value.sortOrder.filter((u) => u !== uid), entries };
};

/** Two clients that share the blocks A, B, C, D. */
function start() {
    const a = client();
    const b = client();
    a.value = value(['A', 'B', 'C', 'D']);
    push(a);
    sync(a, b);
    apply(b);
    apply(a);
    return { a, b };
}

const converged = (a, b, label) => {
    apply(a);
    apply(b);
    assert.deepEqual(a.value.sortOrder, b.value.sortOrder, `${label}: same order on both`);
    return a.value.sortOrder;
};

// Moves of different blocks: both stay.
{
    const { a, b } = start();
    move(a, 'A', 3); // B C D A
    move(b, 'D', 0); // D A B C
    push(a);
    push(b);
    sync(a, b);
    const order = converged(a, b, 'different moves');
    assert.equal(order.indexOf('D'), 0, `D moved to the start: ${order}`);
    assert.equal(order.at(-1), 'A', `A moved to the end: ${order}`);
}

// Moves of the same block: one wins, the block is there once.
{
    const { a, b } = start();
    move(a, 'B', 3);
    move(b, 'B', 0);
    push(a);
    push(b);
    sync(a, b);
    const order = converged(a, b, 'same block');
    assert.equal(order.filter((u) => u === 'B').length, 1, `B once: ${order}`);
    assert.equal(order.length, 4);
}

// Two adds at the same place: both stay.
{
    const { a, b } = start();
    add(a, 'X', 2);
    add(b, 'Y', 2);
    push(a);
    push(b);
    sync(a, b);
    const order = converged(a, b, 'two adds');
    assert.ok(order.includes('X') && order.includes('Y') && order.length === 6, `both adds: ${order}`);
    assert.deepEqual(order.filter((u) => 'ABCD'.includes(u)), ['A', 'B', 'C', 'D'], `old order kept: ${order}`);
    assert.equal(a.value.entries.Y.fields.blockText, 'Y', 'A gets the snapshot of the block that B added');
}

// An add and a delete at the same time: both stay.
{
    const { a, b } = start();
    add(a, 'X', 1);
    remove(b, 'C');
    push(a);
    push(b);
    sync(a, b);
    const order = converged(a, b, 'add and delete');
    assert.deepEqual(order, ['A', 'X', 'B', 'D']);
}

// A delete and a move of the same block: the delete wins.
{
    const { a, b } = start();
    remove(a, 'B');
    move(b, 'B', 3);
    push(a);
    push(b);
    sync(a, b);
    const order = converged(a, b, 'delete and move');
    assert.ok(!order.includes('B'), `B deleted: ${order}`);
}

// A client that has not applied a remote add does not delete it on its next push.
{
    const { a, b } = start();
    add(a, 'X', 0);
    push(a);
    sync(a, b);
    // B pushes a local change before it applies the remote add.
    b.value.entries.C.enabled = false;
    push(b);
    sync(a, b);
    const order = converged(a, b, 'unapplied add');
    assert.ok(order.includes('X'), `X stays: ${order}`);
    assert.equal(readModel(modelOf(a)).items.C.e, false, 'the status change arrives');
}

// A client that got a remote delete, but did not apply it yet, does not add the block again on its push.
{
    const { a, b } = start();
    remove(a, 'C');
    push(a);
    sync(a, b);
    // B still shows C, and pushes another change first.
    move(b, 'A', 3);
    push(b);
    sync(a, b);
    const order = converged(a, b, 'unapplied delete');
    assert.ok(!order.includes('C'), `C stays deleted: ${order}`);
    assert.equal(order.at(-1), 'A', `B's move arrives: ${order}`);
}

// Swaps of neighbors ("Move down" on P, "Move up" on R) at the same time. A swap alone does not tell
// which block moved; the hint (the block the user acted on) does. Both intents stay: P below Q, R above Q.
{
    const a = client();
    const b = client();
    a.value = value(['P', 'Q', 'R']);
    push(a);
    sync(a, b);
    apply(b);
    apply(a);
    move(a, 'P', 1); // Q P R
    move(b, 'R', 1); // P R Q
    push(a, 'P');
    push(b, 'R');
    sync(a, b);
    const order = converged(a, b, 'swaps with hints');
    assert.deepEqual(order, ['R', 'Q', 'P'], `both moves keep their intent: ${order}`);
}

// A disable and a move of the same block at the same time: both stay.
{
    const { a, b } = start();
    a.value.entries.B.enabled = false;
    move(b, 'B', 3);
    push(a);
    push(b);
    sync(a, b);
    const order = converged(a, b, 'disable and move');
    assert.equal(order.at(-1), 'B');
    assert.equal(a.value.entries.B.enabled, false);
    assert.equal(b.value.entries.B.enabled, false);
}

// buildValue: an entry that the local value does not have takes the snapshot `v` of the model.
{
    const { a } = start();
    const model = modelOf(a);
    a.doc.transact(() => {
        const item = new Y.Map();
        model.set('S', item);
        item.set('o', 'zz');
        item.set('t', 'textBlock');
        item.set('e', false);
        item.set('v', { title: 'Snap', fields: { blockText: 'from the snapshot' } });
    });
    const local = { ...value(['A', 'B', 'C', 'D']), extra: 1 };
    local.entries.A.fields.blockText = 'local A';
    const built = buildValue(model, local);
    assert.deepEqual(built.sortOrder, ['A', 'B', 'C', 'D', 'S']);
    assert.equal(built.extra, 1, 'other keys of the local value stay');
    assert.deepEqual(built.entries.S, { title: 'Snap', fields: { blockText: 'from the snapshot' }, collapsed: false, type: 'textBlock', enabled: false, enabledForSite: true });
    assert.equal(built.entries.A.fields.blockText, 'local A', 'a known entry keeps its local fields');

    // An entry with no snapshot fields has no fields key, and complete() may fill it.
    a.doc.transact(() => model.get('S').set('v', { title: null }));
    assert.equal('fields' in buildValue(model, local).entries.S, false);
    const completed = buildValue(model, local, (uid, entry) => (uid === 'S' ? { ...entry, fields: { blockText: 'live' } } : entry));
    assert.equal(completed.entries.S.fields.blockText, 'live');
    assert.equal(buildValue(model, local, () => null).entries.S.type, 'textBlock', 'a null from complete keeps the entry');
}

// Two adds at the end at the same time get the same key. A block between them later gets a place: the
// second one gets a new key too. A change elsewhere keeps the tie.
{
    const { a, b } = start();
    add(a, 'X', 4);
    add(b, 'Y', 4);
    push(a);
    push(b);
    sync(a, b);
    const tied = converged(a, b, 'two adds at the end');
    const keyOf = (uid) => modelOf(a).get(uid).get('o');
    assert.equal(keyOf('X'), keyOf('Y'), 'the two adds have the same key');
    const [first, second] = tied.slice(4);
    move(a, 'A', 1);
    push(a);
    assert.equal(keyOf(second), keyOf(first), 'a change elsewhere keeps the tie');
    add(a, 'W', 5);
    push(a);
    sync(a, b);
    assert.deepEqual(converged(a, b, 'a block between the tie'), ['B', 'A', 'C', 'D', first, 'W', second]);
}

// Random concurrent edits: always the same order on both, each block once.
{
    let seed = 7;
    const random = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    let next = 0;
    for (let round = 0; round < 300; round++) {
        const { a, b } = start();
        for (const c of [a, b]) {
            for (let step = 0; step < 3; step++) {
                const order = c.value.sortOrder;
                const action = random();
                if (action < 0.4 && order.length) move(c, order[Math.floor(random() * order.length)], Math.floor(random() * order.length));
                else if (action < 0.7) add(c, `N${next++}`, Math.floor(random() * (order.length + 1)));
                else if (order.length > 1) remove(c, order[Math.floor(random() * order.length)]);
            }
            push(c);
        }
        sync(a, b);
        const order = converged(a, b, `random round ${round}`);
        assert.equal(new Set(order).size, order.length, `no block twice: ${order}`);
        assert.deepEqual(orderOf(modelOf(a)), orderOf(modelOf(b)));
    }
}

// A uid that a member with a changed script wrote.
// `__proto__` as a key of the value's `entries` would set the prototype of that object.
{
    const model = new Y.Doc().getMap('m');
    for (const [uid, key] of [['u1', 'a'], ['__proto__', 'b']]) {
        const item = new Y.Map();
        model.set(uid, item);
        item.set('t', 'textBlock');
        item.set('o', key);
    }
    assert.deepEqual(orderOf(model), ['u1']);
    const value = buildValue(model, null);
    assert.deepEqual(value.sortOrder, ['u1']);
    assert.equal(Object.getPrototypeOf(value.entries), Object.prototype);
}

// writerOf: the client that wrote a key (it reads Yjs internals).
{
    const a = new Y.Doc();
    const b = new Y.Doc();
    a.getMap('m').set('v', 1);
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    assert.equal(writerOf(b.getMap('m'), 'v'), a.clientID, 'the first writer');
    b.getMap('m').set('v', 2);
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
    assert.equal(writerOf(a.getMap('m'), 'v'), b.clientID, 'the last writer');
    assert.equal(writerOf(a.getMap('m'), 'other'), undefined, 'a key that the map lacks');
    assert.equal(writerOf(undefined, 'v'), undefined, 'no map');
}

console.log('blocks: all checks passed');
