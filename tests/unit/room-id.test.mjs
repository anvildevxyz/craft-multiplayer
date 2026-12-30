// Unit tests for the room ID check (transport.js, sameRoom()) and the paths around it: which
// page leaves when two pages have the documents of different rooms, a page that is not ready, a forged
// room ID, an error on a ready page, and two new members next to a member that left without a word.
// Run: node tests/unit/room-id.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as Y from 'yjs';
import { toBase64 } from '../../resources/js/bytes.js';
import { httpChannel, relayBridge } from '../../resources/js/channels.js';
import { connect } from '../../resources/js/transport.js';
import { advance, craft, createBus, fakeFetch, recorder, ROOM, useFakeTime } from './fake-bus.mjs';

useFakeTime();
globalThis.document.hidden = false;

/** A client that joins an empty room, becomes the seed, and fills the room with `text`. */
async function seedWith(bus, client, text) {
    bus.join(client);
    await bus.run(2000);
    assert.deepEqual(await client.transport.ready, { seed: true });
    client.doc.getText('t').insert(0, text);
    await bus.run(200);
}

/** Counts the times that a client's page leaves its room (`restarted`) or starts again (`reseed`). */
function watch(...clients) {
    for (const client of clients) {
        client.restarted = 0;
        client.reseeds = 0;
        client.transport.listen('restarted', () => client.restarted++);
        client.transport.listen('reseed', () => client.reseeds++);
    }
}
const state = (promise) => Promise.race([promise, Promise.resolve('pending')]);
const memberOf = (client) => ({ id: client.userId, name: `User ${client.userId}`, ...client.member });

test('a page that is not ready does not apply an update of another room', async () => {
    const bus = createBus();
    const a = bus.client(1, { clientId: 10 });
    await seedWith(bus, a, 'Content');
    const j = bus.client(2, { clientId: 20 });
    const k = bus.client(3, { clientId: 30 });
    // j never hears a, and fills the room a second time. a's state for k is on its way.
    const held = [];
    bus.drop = (message, from, to) => {
        if (from === a && to === j) return true;
        if (from === a && to === k && message.t === 'sync') {
            held.push(message);
            return true;
        }
        return false;
    };
    bus.join(j);
    await bus.run(11500);
    bus.join(k);
    await bus.run(700);
    assert.deepEqual(await state(j.transport.ready), { seed: true });
    assert.equal(await state(k.transport.ready), 'pending');
    j.doc.getText('t').insert(0, 'Content');
    await bus.run(200);
    watch(a, j, k);
    k.handlers.message(structuredClone(held[0]), '1');
    await bus.run(200);
    assert.deepEqual(await state(k.transport.ready), { seed: false });
    assert.equal(k.text(), 'Content', 'k has the state of a, without the update of the other room');
    bus.drop = null;
    k.doc.getText('t').insert(0, 'K:');
    await bus.run(8000);
    assert.equal(a.text(), 'K:Content');
    assert.equal(k.text(), 'K:Content');
    assert.deepEqual([a.restarted, j.restarted, k.restarted], [0, 1, 0], 'the page that filled the room a second time leaves');
    bus.destroy();
});

test('a page that is not ready applies the updates of its room that came before the state', async () => {
    const bus = createBus();
    const a = bus.client(1, { clientId: 10 });
    await seedWith(bus, a, 'Content');
    const b = bus.client(2, { clientId: 20 });
    const held = [];
    bus.drop = (message, from, to) => to === b && message.t === 'sync' && held.push(message) > 0;
    bus.join(b);
    await bus.run(500);
    a.doc.getText('t').insert(0, 'More ');
    await bus.run(500);
    assert.equal(b.text(), '', 'the update waits for the state');
    bus.drop = null;
    b.handlers.message(structuredClone(held[0]), '1');
    await bus.run(500);
    assert.equal(b.text(), 'More Content');
    bus.destroy();
});

test('relay: the messages that wait over a rejoin say that the page came back', async () => {
    let conns = 0;
    let gone = false;
    const bodies = [];
    fakeFetch((request) => {
        if (request.action === 'join') return { json: { conn: `c${++conns}`, cursor: 0, members: [{ id: 1, name: 'U1' }] } };
        if (request.action === 'sync') {
            if (gone && request.body.conn === 'c1') return { status: 410, json: {} };
            bodies.push(request.body);
            return { json: { cursor: 0, messages: [], server: [], members: [{ id: 1, name: 'U1' }] } };
        }
        return { json: {} };
    });
    const doc = new Y.Doc();
    const open = async (c, room, handlers) => ({ channel: httpChannel({}, craft, ROOM, handlers), mode: 'http' });
    const transport = connect({ doc, context: { room: ROOM, userId: 1 } }, craft, open);
    await advance(2500);
    assert.deepEqual(await transport.ready, { seed: true });
    doc.getText('t').insert(0, 'a');
    // Longer than the beat after that update: no request is on its way when the user types again.
    await advance(3000);
    // The laptop slept, and the relay forgot the connection. The user types before the next poll.
    gone = true;
    doc.getText('t').insert(0, 'typed after wake');
    await advance(4000);
    const after = bodies.filter((body) => body.conn === 'c2').flatMap((body) => body.messages).filter((message) => message.rid);
    assert.deepEqual(after.slice(0, 2).map((message) => message.t), ['upd', 'hello'], 'the update that waited goes before the hello');
    assert.ok(after.slice(0, 2).every((message) => message.back === 1), 'and both say `back`');
    transport.destroy();
});

test('an error that is not a refusal keeps a ready page in the room: it joins again', async () => {
    const bus = createBus();
    const a = bus.client(1, { clientId: 10 });
    await seedWith(bus, a, 'Content');
    const b = bus.client(2, { clientId: 20 });
    bus.join(b);
    await bus.run(4000);
    watch(a, b);
    const states = [];
    const onStatus = (event) => states.push(event.detail.state);
    document.addEventListener('multiplayer:status', onStatus);
    // The WebSocket server starts again (a deploy): the channel auth answers 503.
    b.online = false;
    b.inRoom = false;
    b.handlers.error({ type: 'AuthError', status: 503 });
    b.doc.getText('t').insert(0, 'unsent ');
    await bus.run(1000);
    assert.deepEqual(b.leaves, [], 'the page keeps its channel');
    assert.deepEqual(states, ['offline']);
    assert.equal(b.transport.mode(), 'echo');
    await bus.run(5000);
    assert.equal(b.rejoins, 1, 'it asks for the channel again');
    b.handlers.error({ type: 'AuthError', status: 503 });
    await bus.run(11000);
    assert.equal(b.rejoins, 2, 'and again after a longer time');
    b.online = true;
    bus.join(b);
    await bus.run(8000);
    assert.equal(states.at(-1), 'ready');
    assert.equal(a.text(), 'unsent Content', 'the edit of the time without the channel reaches the room');
    assert.equal(b.text(), 'unsent Content');
    assert.deepEqual([a.restarted, b.restarted], [0, 0]);
    document.removeEventListener('multiplayer:status', onStatus);
    bus.destroy();
});

test('the same error on a page that was never ready: the page works alone', async () => {
    const bus = createBus();
    const a = bus.client(1, { clientId: 10 });
    await seedWith(bus, a, 'Content');
    const b = bus.client(2, { clientId: 20 });
    b.handlers.error({ type: 'AuthError', status: 503 });
    await bus.run(8000);
    assert.deepEqual(await b.transport.ready, { seed: true });
    assert.equal(b.leaves.length, 1, 'it leaves the channel');
    assert.equal(b.rejoins, 0);
    assert.equal(b.transport.mode(), null);
    bus.destroy();
});

test('all pages lose the channel and come back: nobody leaves the room', async () => {
    const bus = createBus();
    const a = bus.client(1, { clientId: 10 });
    await seedWith(bus, a, 'Content');
    const b = bus.client(2, { clientId: 20 });
    bus.join(b);
    await bus.run(4000);
    watch(a, b);
    for (const client of [a, b]) {
        client.inRoom = false;
        client.handlers.error({ type: 'AuthError', status: 502 });
    }
    await bus.run(6000);
    bus.join(a, b);
    await bus.run(8000);
    a.doc.getText('t').insert(0, 'After ');
    await bus.run(1000);
    assert.equal(b.text(), 'After Content');
    assert.deepEqual([a.restarted, b.restarted], [0, 0]);
    assert.equal(bus.sent('upd', a).at(-1).back, undefined, 'a page that heard no other room for one round is in its room again');
    // A new member gets the state from them.
    const c = bus.client(3, { clientId: 30 });
    bus.join(c);
    await bus.run(4000);
    assert.deepEqual(await state(c.transport.ready), { seed: false });
    assert.equal(c.text(), 'After Content');
    bus.destroy();
});

test('an error after destroy() does nothing', async () => {
    const bus = createBus();
    const a = bus.client(1, { clientId: 10 });
    await seedWith(bus, a, 'Content');
    a.transport.destroy();
    const leaves = a.leaves.length;
    a.handlers.error({ type: 'AuthError', status: 403 });
    await bus.run(100);
    assert.equal(a.leaves.length, leaves, 'no second leave');
});

test('a forged room ID from one editor does not make the other members leave', async () => {
    const bus = createBus();
    const a = bus.client(1, { clientId: 10 });
    await seedWith(bus, a, 'Content');
    const b = bus.client(2, { clientId: 20 });
    const evil = bus.client(4, { clientId: 40 });
    bus.join(b);
    await bus.run(4000);
    bus.join(evil);
    await bus.run(4000);
    watch(a, b);
    const older = '000000000aaaaaa';
    // Not a document message; not the format of a room ID.
    evil.channel.send({ t: 'aw', c: 40, r: 1, rid: older });
    evil.channel.send({ t: 'beat', c: 40, us: 1, rid: older });
    evil.channel.send({ t: 'hello', c: 40, sv: toBase64(Y.encodeStateVector(evil.doc)), rid: '0' });
    await bus.run(500);
    assert.deepEqual([a.restarted, b.restarted], [0, 0]);
    // A client that was in this page's room cannot be in an older one.
    evil.doc.getText('t').insert(0, 'x');
    await bus.run(500);
    assert.equal(a.text(), 'xContent');
    evil.channel.send({ t: 'hello', c: 40, sv: toBase64(Y.encodeStateVector(evil.doc)), rid: older });
    await bus.run(500);
    assert.deepEqual([a.restarted, b.restarted], [0, 0]);
    assert.equal(b.transport.mode(), 'echo');
    bus.destroy();
});

for (const offset of [0, 400, 1000, 1600, 2900]) {
    test(`a member that left without a word, and two new members ${offset} ms apart: one fills the room`, async () => {
        const bus = createBus();
        const ghost = bus.client(9, { clientId: 5 });
        ghost.inRoom = true;
        ghost.online = false;
        const a = bus.client(1, { clientId: 10 });
        const b = bus.client(2, { clientId: 20 });
        watch(a, b);
        const seeds = [];
        for (const client of [a, b]) {
            client.transport.ready.then(({ seed }) => {
                if (!seed) return;
                seeds.push(client);
                client.doc.getText('t').insert(0, 'Content');
            });
        }
        bus.join(a);
        await bus.run(offset);
        bus.join(b);
        await bus.run(20000);
        assert.deepEqual(seeds, [a], 'the new member with the lower client ID');
        assert.equal(a.text(), 'Content');
        assert.equal(b.text(), 'Content');
        assert.deepEqual([a.restarted, b.restarted], [0, 0]);
        bus.destroy();
    });
}

test('three pages: a page that came back hears the other room first, and stays in its own room', async () => {
    const bus = createBus();
    const z = bus.client(1, { clientId: 10 });
    await seedWith(bus, z, 'Content');
    const y = bus.client(2, { clientId: 20 });
    bus.join(y);
    await bus.run(4000);
    // x hears nobody and fills the room a second time.
    const x = bus.client(3, { clientId: 30 });
    bus.drop = (message, from, to) => to === x || from === x;
    bus.join(x);
    await bus.run(14000);
    assert.deepEqual(await state(x.transport.ready), { seed: true });
    watch(x, y, z);
    bus.drop = (message, from, to) => from === z && to === y;
    bus.reconnect(y);
    await bus.run(300);
    bus.drop = null;
    await bus.run(1000);
    z.doc.getText('t').insert(0, 'z');
    await bus.run(8000);
    assert.deepEqual([x.restarted, y.restarted, z.restarted], [1, 0, 0]);
    assert.equal(y.text(), 'zContent');
    bus.destroy();
});

test('a page that came back does not answer a new member before it knows its room', async () => {
    const bus = createBus();
    const a = bus.client(1, { clientId: 10 });
    await seedWith(bus, a, 'Old');
    a.online = false;
    bus.leave(a);
    const b = bus.client(2, { clientId: 20 });
    await seedWith(bus, b, 'New');
    watch(a, b);
    // a comes back; the answer of b to it is slow. A new member joins in that time.
    bus.drop = (message, from, to) => from === b && to === a;
    a.online = true;
    bus.join(a);
    const c = bus.client(3, { clientId: 5 });
    bus.join(c);
    await bus.run(2000);
    assert.equal(c.text(), 'New', 'the new member has the state of the room, not of the page that came back');
    bus.drop = null;
    b.doc.getText('t').insert(0, 'x');
    await bus.run(8000);
    assert.deepEqual([a.restarted, b.restarted], [1, 0]);
    assert.equal(c.text(), 'xNew');
    bus.destroy();
});

test('a member list that grows is no return of the page', async () => {
    fakeFetch((request) => (request.action === 'peek' ? { json: { users: [{ id: 7, name: 'Relay' }] } } : { json: { conn: 'm1', cursor: 0, members: [], messages: [], server: [] } }));
    const { handlers, calls } = recorder();
    const bridge = relayBridge({}, craft, ROOM, handlers);
    bridge.here([{ id: 1, name: 'U1' }]);
    await advance(100);
    assert.equal(calls.here.length, 2);
    assert.equal(calls.here[0][1], false);
    assert.equal(calls.here[1][1], true, 'the second list says that the page did not leave');
    bridge.leave({ flush: false });

    const bus = createBus();
    const a = bus.client(1, { clientId: 10 });
    await seedWith(bus, a, 'Content');
    a.handlers.here([memberOf(a), { id: 7, name: 'Relay' }], true);
    await bus.run(100);
    const hello = bus.sent('hello', a).at(-1);
    assert.equal(typeof hello.rid, 'string');
    assert.equal(hello.back, undefined);
    bus.destroy();
});

test('the transport says when parts of the room state arrive', async () => {
    const bus = createBus({ chunk: 10 });
    const a = bus.client(1, { clientId: 10 });
    await seedWith(bus, a, 'A long content that goes in many parts. '.repeat(5));
    const b = bus.client(2, { clientId: 20 });
    assert.equal(b.transport.receiving(), false);
    // Only the first parts arrive.
    bus.drop = (message, from, to) => to === b && message.t === 'sync' && message.i > 3;
    bus.join(b);
    await bus.run(500);
    assert.equal(b.transport.receiving(), true);
    bus.drop = null;
    await bus.run(6000);
    assert.deepEqual(await state(b.transport.ready), { seed: false });
    assert.equal(b.transport.receiving(), false);
    bus.destroy();
});

// Two pages with the documents of different rooms, in each state. `older` and `newer`: the page of
// the room that was filled first, and of the one that was filled later. Exactly one editor leaves, and
// the result does not depend on which page speaks first.
const TABLE = [
    // [older page, newer page, the page that leaves]
    ['editor', 'editor', 'newer'],
    ['editor back', 'editor', 'older'],
    ['editor', 'editor back', 'newer'],
    ['editor back', 'editor back', 'newer'],
    ['watcher', 'editor', 'older'],
    ['watcher back', 'editor', 'older'],
    ['watcher', 'editor back', 'older'],
    ['watcher back', 'editor back', 'older'],
    ['editor', 'watcher', 'newer'],
    ['editor back', 'watcher', 'newer'],
    ['editor', 'watcher back', 'newer'],
    ['editor back', 'watcher back', 'newer'],
    ['watcher', 'watcher', null],
    ['watcher back', 'watcher back', null],
];
for (const [olderKind, newerKind, leaves] of TABLE) {
    for (const first of ['older', 'newer']) {
        test(`pages of two rooms: ${olderKind} (older room), ${newerKind} (newer room), the ${first} page speaks first`, async () => {
            const bus = createBus();
            const make = (userId, kind) => bus.client(userId, { clientId: userId * 10, member: kind.startsWith('watcher') ? { role: 'watch' } : {} });
            const older = make(1, olderKind);
            const newer = make(2, newerKind);
            const kindOf = (page) => (page === older ? olderKind : newerKind);
            // Each page fills its room while the other is not there.
            await seedWith(bus, older, 'Content');
            older.inRoom = false;
            older.online = false;
            await bus.run(1000);
            await seedWith(bus, newer, 'Content');
            watch(older, newer);
            // Then they are in one room. A page that is `back` hears nothing until it gets its member
            // list again.
            older.inRoom = true;
            const members = [memberOf(older), memberOf(newer)];
            older.handlers.joining(memberOf(newer));
            newer.handlers.joining(memberOf(older));
            for (const page of [older, newer]) page.online = !kindOf(page).endsWith('back');
            const pages = first === 'older' ? [older, newer] : [newer, older];
            for (const page of pages) {
                const kind = kindOf(page);
                page.online = true;
                if (kind.endsWith('back')) page.handlers.here(members);
                // A watcher sends no update: it asks the room (a hello with its room ID).
                else if (kind.startsWith('watcher')) page.channel.send({ t: 'hello', c: page.doc.clientID, sv: toBase64(Y.encodeStateVector(page.doc)), rid: bus.sent('hello', page).at(-1)?.rid ?? ridOf(bus, page) });
                else page.doc.getText('t').insert(0, 'x');
                await bus.run(100);
            }
            await bus.run(12000);
            // Both speak again, so that each page saw the other in its last state.
            for (const page of pages) if (!page.restarted && !page.reseeds && page.transport.mode()) page.doc.getText('t').insert(0, 'y');
            await bus.run(12000);
            const gone = (page) => page.restarted + page.reseeds;
            const expected = { older: leaves === 'older' ? 1 : 0, newer: leaves === 'newer' ? 1 : 0 };
            assert.deepEqual({ older: gone(older), newer: gone(newer) }, expected);
            // An editor leaves with `restarted`, a watcher starts again with `reseed`.
            for (const [page, kind] of [[older, olderKind], [newer, newerKind]]) {
                assert.equal(page.restarted, kind.startsWith('editor') ? gone(page) : 0);
            }
            bus.destroy();
        });
    }
}

/** The room ID of a client: a watcher sends none, so the test reads it from an answer to it. */
function ridOf(bus, client) {
    return bus.log.filter((entry) => entry.from === client && entry.message.rid).at(-1)?.message.rid;
}

test('a page that is not ready and a ready page: nobody leaves', async () => {
    const bus = createBus();
    const a = bus.client(1, { clientId: 10 });
    await seedWith(bus, a, 'Content');
    const b = bus.client(2, { clientId: 20 });
    watch(a, b);
    bus.drop = (message, from, to) => to === b && message.t === 'sync';
    bus.join(b);
    a.doc.getText('t').insert(0, 'x');
    await bus.run(6000);
    assert.equal(await state(b.transport.ready), 'pending');
    assert.deepEqual([a.restarted, b.restarted], [0, 0]);
    bus.drop = null;
    await bus.run(6000);
    assert.equal(b.text(), 'xContent');
    bus.destroy();
});
