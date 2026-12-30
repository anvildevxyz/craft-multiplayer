// Unit tests for the room protocol of the transport: the join and the seed, one answer for
// a late joiner, the three repairs of lost messages (gap check, beat and pull, need), a reconnect with
// edits made offline, and a transport without a channel.
// Run: node tests/unit/transport.test.mjs

import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import * as Y from 'yjs';
import { connect } from '../../resources/js/transport.js';
import { craft, createBus, ROOM, settle, useFakeTime } from './fake-bus.mjs';

useFakeTime();

/** A room with clients that are ready: the first one seeds, the others join one by one. */
async function readyRoom(count, options = {}) {
    const bus = createBus(options);
    const clients = [];
    for (let n = 1; n <= count; n++) {
        const client = bus.client(n, { clientId: n * 10 });
        bus.join(client);
        await bus.run(n === 1 ? 2000 : 500);
        clients.push(client);
    }
    for (const client of clients) assert.ok(await client.transport.ready);
    return { bus, clients };
}

/** Text that does not compress: its update is about as long as the text. */
const noise = (length) => Array.from({ length }, (_, i) => String.fromCharCode(97 + ((i * 7919) % 26))).join('');

test('two clients that join at the same time: the lower client ID seeds, the other gets its state', async () => {
    const bus = createBus();
    const a = bus.client(1, { clientId: 10 });
    const b = bus.client(2, { clientId: 20 });
    let seeds = null;
    Promise.all([a.transport.ready, b.transport.ready]).then((results) => (seeds = results.map((r) => r.seed)));
    bus.join(a, b);
    await bus.run(6000);
    assert.deepEqual(seeds, [true, false], 'only the client with the lower ID seeds');

    a.doc.getText('t').insert(0, 'Hello');
    await bus.run(200);
    assert.equal(b.text(), 'Hello');
    bus.destroy();
});

test('a late joiner gets the state from one member only', async () => {
    const { bus, clients } = await readyRoom(3);
    clients[0].doc.getText('t').insert(0, 'state of the room');
    await bus.run(200);

    const late = bus.client(4, { clientId: 5 });
    let seed = null;
    late.transport.ready.then((result) => (seed = result.seed));
    bus.join(late);
    await bus.run(4000);
    assert.equal(seed, false);
    assert.equal(late.text(), 'state of the room');
    const answers = bus.sent('sync').filter((message) => message.to === late.doc.clientID);
    assert.equal(answers.length, 1, 'one member answers, the others cancel their answer');
    bus.destroy();
});

test('a lost single update: the gap check asks the room again', async () => {
    const { bus, clients } = await readyRoom(2);
    const [a, b] = clients;
    let dropped = 0;
    // The update numbers also show the loss (pull): that repair is lost here too.
    bus.drop = (message, from, to) => message.t === 'pull' || (message.t === 'upd' && to === b && dropped++ === 0);

    a.doc.getText('t').insert(0, 'lost ');
    await bus.run(100);
    a.doc.getText('t').insert(5, 'and held');
    await bus.run(100);
    assert.equal(dropped, 2, 'the first update is lost, the second arrives');
    assert.equal(b.text(), '', 'Yjs holds the second update: it depends on the lost one');

    const hellosBefore = bus.sent('hello', b).length;
    await bus.run(5000);
    assert.equal(b.text(), 'lost and held');
    const hellos = bus.sent('hello', b).slice(hellosBefore);
    assert.ok(hellos.length >= 1 && hellos.every((message) => !message.j), 'b says hello again, without j');
    bus.destroy();
});

test('a delete that waits for a lost update: the gap check asks the room again', async () => {
    const { bus, clients } = await readyRoom(2);
    const [a, b] = clients;
    let dropped = 0;
    // The update numbers also show the loss (pull): that repair is lost here too.
    bus.drop = (message, from, to) => message.t === 'pull' || (message.t === 'upd' && to === b && dropped++ === 0);

    a.doc.getText('t').insert(0, 'lost text');
    await bus.run(100);
    a.doc.getText('t').delete(0, 5);
    await bus.run(100);
    assert.equal(dropped, 2, 'the insert is lost, the delete arrives');
    assert.ok(b.doc.store.pendingDs, 'Yjs holds the delete: it depends on the lost insert');

    const hellosBefore = bus.sent('hello', b).length;
    await bus.run(5000);
    assert.equal(b.text(), 'text');
    assert.ok(bus.sent('hello', b).length > hellosBefore, 'b says hello again');
    bus.destroy();
});

test('a beat with a higher update number makes the receiver pull the lost last update', async () => {
    const { bus, clients } = await readyRoom(2);
    const [a, b] = clients;
    a.doc.getText('t').insert(0, 'one ');
    await bus.run(100);
    assert.equal(b.text(), 'one ');

    bus.drop = (message, from, to) => message.t === 'upd' && to === b;
    a.doc.getText('t').insert(4, 'two');
    await bus.run(100);
    bus.drop = null;
    assert.equal(b.text(), 'one ', 'the last update is lost');

    await bus.run(3000);
    const pulls = bus.sent('pull', b);
    assert.equal(pulls.length, 1, 'b asks a once');
    assert.equal(pulls[0].to, a.doc.clientID);
    assert.equal(b.text(), 'one two', 'the answer brings the lost change');
    bus.destroy();
});

test('a large update goes in parts no larger than chunk, and applies when all parts are here, in any order', async () => {
    const { bus, clients } = await readyRoom(2, { chunk: 100 });
    const [a, b] = clients;
    const held = [];
    bus.drop = (message, from, to) => {
        if (message.t !== 'upd' || to !== b) return false;
        held.push(message);
        return true;
    };
    const text = noise(1000);
    a.doc.getText('t').insert(0, text);
    await bus.run(100);
    bus.drop = null;

    assert.ok(held.length > 10, `the update goes in parts (${held.length})`);
    assert.ok(held.every((part) => part.d.length <= 100), 'no part is larger than chunk');
    assert.ok(held.every((part) => part.n === held.length && part.m === held[0].m));

    // Reverse order, the first part last.
    const order = held.slice(1).reverse().concat(held[0]);
    for (const part of order.slice(0, -1)) b.handlers.message(structuredClone(part), '1');
    assert.equal(b.text(), '', 'nothing applies before the last part');
    b.handlers.message(structuredClone(order.at(-1)), '1');
    assert.equal(b.text(), text);
    bus.destroy();
});

test('a lost part: the receiver asks for it with need, and the sender sends only that part again', async () => {
    const { bus, clients } = await readyRoom(2, { chunk: 100 });
    const [a, b] = clients;
    let lost = null;
    bus.drop = (message, from, to) => {
        if (message.t !== 'upd' || to !== b || message.i !== 3 || lost) return false;
        lost = message;
        return true;
    };
    const text = noise(1000);
    a.doc.getText('t').insert(0, text);
    await bus.run(100);
    assert.ok(lost, 'part 3 is lost');
    assert.equal(b.text(), '');

    await bus.run(3000);
    const needs = bus.sent('need', b);
    assert.equal(needs.length, 1);
    assert.deepEqual({ to: needs[0].to, m: needs[0].m, parts: needs[0].parts }, { to: a.doc.clientID, m: lost.m, parts: [3] });
    const copies = bus.sent('upd', a).filter((message) => message.m === lost.m);
    assert.equal(copies.length, lost.n + 1, 'a sends one part again');
    assert.equal(copies.filter((message) => message.i === 3).length, 2);
    assert.equal(b.text(), text);
    bus.destroy();
});

test('assemble ignores bad parts and keeps at most 200 open multi-part messages', async () => {
    const { bus, clients } = await readyRoom(1);
    const [b] = clients;
    const from = (message) => b.handlers.message({ t: 'upd', c: 77, ...message }, '9');
    // A part opens a multi-part message only when it is valid: then b asks for the rest later (need).
    from({ m: 1, i: 0, n: 2001, d: 'AAA=' });
    from({ m: 2, i: 2, n: 2, d: 'AAA=' });
    from({ m: 3, i: -1, n: 2, d: 'AAA=' });
    from({ m: 4, i: 0, n: 2, d: 42 });
    from({ m: 5, i: 0.5, n: 2, d: 'AAA=' });
    await bus.run(2500);
    assert.deepEqual(bus.sent('need', b), [], 'no bad part opens a multi-part message');

    for (let m = 100; m < 350; m++) from({ m, i: 0, n: 2, d: 'AAA=' });
    await bus.run(2500);
    const asked = new Set(bus.sent('need', b).map((message) => message.m));
    assert.equal(asked.size, 200, 'at most 200 open multi-part messages');
    assert.ok(!asked.has(100) && asked.has(150) && asked.has(349), 'the oldest ones are dropped');
    bus.destroy();
});

test('edits made offline reach the room after a reconnect, without a new edit', async () => {
    const { bus, clients } = await readyRoom(2);
    const [a, b] = clients;
    a.doc.getText('t').insert(0, 'online ');
    await bus.run(100);
    assert.equal(b.text(), 'online ');

    // The WebSocket of a is down: its update and its beat are lost.
    a.online = false;
    a.doc.getText('t').insert(7, 'offline');
    await bus.run(3000);
    assert.equal(b.text(), 'online ');

    bus.reconnect(a);
    await bus.run(3000);
    assert.equal(b.text(), 'online offline');
    assert.equal(a.text(), 'online offline');
    bus.destroy();
});

test('a hello without j gets no answer when the states are equal', async () => {
    const { bus, clients } = await readyRoom(2);
    const [a] = clients;
    a.doc.getText('t').insert(0, 'same');
    await bus.run(3000);
    const before = bus.sent('sync').length;
    // The member list of a has more members: a did not leave, and says hello again.
    a.handlers.here(a.transport.members(), true);
    await bus.run(3000);
    assert.equal(bus.sent('hello', a).at(-1).j, undefined, 'a says hello without j');
    assert.equal(bus.sent('sync').length, before, 'no answer');
    // A member that came back gets one answer: it says that the room is still there.
    bus.reconnect(a);
    await bus.run(3000);
    assert.equal(bus.sent('hello', a).at(-1).back, 1);
    assert.equal(bus.sent('sync').length, before + 1);
    assert.equal(bus.sent('sync').at(-1).back, undefined);
    bus.destroy();
});

test('a transport without a channel keeps nothing', async () => {
    const doc = new Y.Doc();
    const updateListeners = () => doc._observers.get('update')?.size ?? 0;
    const transport = connect({ doc, context: { room: ROOM, userId: 1 } }, craft, () => Promise.resolve({ disabled: 'off' }));
    assert.equal(updateListeners(), 1);
    assert.deepEqual(await transport.ready, { seed: true });
    doc.getText('t').insert(0, 'alone');
    transport.whisper({ t: 'aw', s: null });
    assert.equal(updateListeners(), 0, 'the transport does not listen to the document');
    assert.doesNotThrow(() => transport.flush());
    transport.destroy();
});

test('messages from before the channel opens go out when it opens', async () => {
    let handlers = null;
    let resolve = null;
    const sent = [];
    const channel = { chunk: 6000, send: (message) => sent.push(message.t), idle: () => true, onDrain: () => () => {}, leave() {} };
    const open = (craftArg, room, h) => {
        handlers = h;
        return new Promise((r) => (resolve = r));
    };
    const transport = connect({ doc: new Y.Doc(), context: { room: ROOM, userId: 1 } }, craft, open);
    handlers.here([{ id: 1, name: 'me' }]);
    transport.whisper({ t: 'aw', s: null });
    assert.deepEqual(sent, []);
    resolve({ channel, mode: 'echo' });
    await settle();
    assert.deepEqual(sent, ['hello', 'aw']);
    transport.destroy();
});

test('a page without the co-edit permission for its section edits alone, and does not open the room', async () => {
    const states = [];
    const onStatus = (event) => states.push(event.detail.state);
    document.addEventListener('multiplayer:status', onStatus);
    let opened = false;
    const open = () => {
        opened = true;
        return new Promise(() => {});
    };
    const transport = connect({ doc: new Y.Doc(), context: { room: ROOM, userId: 1, denied: 'section' } }, craft, open);
    assert.deepEqual(await transport.ready, { seed: true });
    assert.equal(opened, false, 'no join request');
    assert.equal(states.at(-1), 'deniedSection');
    document.removeEventListener('multiplayer:status', onStatus);
    transport.destroy();
});

test('a beat from a sender with no update number yet makes the receiver ask once', async () => {
    const bus = createBus();
    const a = bus.client(1, { clientId: 10 });
    bus.join(a);
    await bus.run(2000);
    a.doc.getText('t').insert(0, 'early');
    await bus.run(3000);
    // b joins after a's earlier edits: it has no update number of a yet.
    const b = bus.client(2, { clientId: 20 });
    bus.join(b);
    await bus.run(500);
    assert.equal(b.text(), 'early');

    bus.drop = (message, from, to) => message.t === 'upd' && to === b;
    a.doc.getText('t').insert(5, ' word');
    await bus.run(100);
    bus.drop = null;
    await bus.run(3000);
    assert.equal(bus.sent('pull', b).length, 1, 'b asks a once');
    assert.equal(b.text(), 'early word', 'the answer brings the lost update');

    a.doc.getText('t').insert(10, 's');
    await bus.run(3000);
    assert.equal(bus.sent('pull', b).length, 1, 'no pull when the update arrived');
    bus.destroy();
});

test('a client that left, or that sent nothing for two minutes, is forgotten', async () => {
    const { bus, clients } = await readyRoom(3);
    const [a, b, c] = clients;
    b.doc.getText('t').insert(0, 'b');
    c.doc.getText('t').insert(0, 'c');
    await bus.run(100);
    assert.ok(a.transport.lastSeen(20) && a.transport.lastSeen(30));

    b.transport.destroy();
    assert.equal(a.transport.lastSeen(20), undefined, 'the client of a user who left');
    await bus.run(100000, 1000);
    assert.ok(a.transport.lastSeen(30), 'a quiet client stays for the time of its awareness state');
    await bus.run(30000, 1000);
    assert.equal(a.transport.lastSeen(30), undefined, 'a client without a message for two minutes');
    bus.destroy();
});

test('a page whose WebSocket client does not load says that it cannot join, not that sync is off', async () => {
    const states = [];
    const onStatus = (event) => states.push(event.detail.state);
    document.addEventListener('multiplayer:status', onStatus);
    const transport = connect({ doc: new Y.Doc(), context: { room: ROOM, userId: 1 } }, craft, () => Promise.resolve({ disabled: 'error' }));
    assert.deepEqual(await transport.ready, { seed: true });
    assert.equal(states.at(-1), 'error');
    document.removeEventListener('multiplayer:status', onStatus);
    transport.destroy();
});

test('an observer that fails on the state of the room does not stop the join', async () => {
    const { bus, clients } = await readyRoom(1);
    clients[0].doc.getText('t').insert(0, 'state of the room');
    await bus.run(200);

    const late = bus.client(2, { clientId: 20 });
    late.doc.getText('t').observe(() => {
        throw new Error('observer');
    });
    const warn = mock.method(console, 'warn', () => {});
    let seed = null;
    late.transport.ready.then((result) => (seed = result.seed));
    bus.join(late);
    await bus.run(1000);
    assert.equal(seed, false, 'the client is ready with the state of the room');
    assert.equal(late.text(), 'state of the room');
    assert.match(warn.mock.calls[0].arguments[0], /observer of a remote update/);

    clients[0].doc.getText('t').insert(0, 'More ');
    await bus.run(200);
    assert.equal(late.text(), 'More state of the room', 'a later update arrives too');
    warn.mock.restore();
    bus.destroy();
});

test('an update that Yjs cannot read is dropped with its message', async () => {
    const { bus, clients } = await readyRoom(2);
    const warn = mock.method(console, 'warn', () => {});
    clients[1].handlers.message({ t: 'upd', c: 10, m: 999, i: 0, n: 1, d: 'AQEB', us: 99 }, 1);
    assert.match(warn.mock.calls[0].arguments[0], /Dropped a message/);
    warn.mock.restore();
    bus.destroy();
});

test('a member answers the same pull, need or hello of one client at most once a second', async () => {
    const { bus, clients } = await readyRoom(2, { chunk: 100 });
    const [a, b] = clients;
    const text = noise(1000);
    a.doc.getText('t').insert(0, text);
    await bus.run(200);
    assert.equal(b.text(), text);
    const ask = (message) => a.handlers.message({ c: b.doc.clientID, to: a.doc.clientID, ...message }, '2');
    const emptyState = Buffer.from(Y.encodeStateVector(new Y.Doc())).toString('base64');
    const answers = () => bus.sent('sync', a).filter((message) => message.to === b.doc.clientID && message.i === 0).length;
    const upd = bus.sent('upd', a).at(-1);
    const copies = () => bus.sent('upd', a).filter((message) => message.m === upd.m && message.i === 2).length;

    // pull: each answer is the full state in many parts.
    let before = answers();
    for (let i = 0; i < 5; i++) ask({ t: 'pull', sv: emptyState });
    assert.equal(answers() - before, 1, 'one answer to five pulls');
    await bus.run(1100);
    ask({ t: 'pull', sv: emptyState });
    assert.equal(answers() - before, 2, 'a pull after the cooldown gets its answer');

    // need: the same parts of the same message.
    assert.ok(upd.n > 3, 'the update went out in parts');
    for (let i = 0; i < 5; i++) ask({ t: 'need', m: upd.m, parts: [2] });
    assert.equal(copies(), 2, 'part 2 goes out again one time');

    // hello of a ready member (the gap check, a reconnect).
    await bus.run(1100);
    before = answers();
    for (let i = 0; i < 5; i++) ask({ t: 'hello', sv: emptyState, rid: upd.rid });
    assert.equal(answers() - before, 1, 'one answer to five hellos');
    bus.destroy();
});

test('a member that reconnects two times within a second gets an answer to each hello', async () => {
    const bus = createBus();
    const a = bus.client(1, { clientId: 10 });
    const c = bus.client(2, { clientId: 20 });
    bus.join(a);
    await bus.run(2000);
    a.doc.getText('t').insert(0, 'base ');
    bus.join(c);
    await bus.run(3000);
    c.online = false;
    a.doc.getText('t').insert(5, 'A ');
    c.doc.getText('t').insert(0, 'C ');
    await bus.run(5000);
    // The answer to the first hello is lost: the connection drops again before it arrives.
    bus.reconnect(c);
    bus.drop = (message, from, to) => to === c;
    await bus.run(20);
    c.online = false;
    bus.drop = null;
    await bus.run(500);
    bus.reconnect(c);
    await bus.run(60000);
    assert.equal(c.text(), 'C base A ');
    assert.equal(a.text(), c.text());
    bus.destroy();
});
