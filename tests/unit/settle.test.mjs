// Unit tests for a member that just joined (resources/js/transport.js, settle()): until it has the
// awareness states of the other members, it does not lead, and the others do not count it for the leader.
// Run: node --test tests/unit/settle.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAwareness } from '../../resources/js/awareness.js';
import { SETTLE_WAIT } from '../../resources/js/transport.js';
import { createBus, ROOM, useFakeTime } from './fake-bus.mjs';

useFakeTime();

/** A client with awareness, wired as cp.js does it. `leads()` is the rule of cp.js for the page. */
function member(bus, userId, clientId) {
    const client = bus.client(userId, { clientId });
    const session = { doc: client.doc, context: { room: ROOM, userId, userName: `User ${userId}` }, bindings: new Map(), ready: false };
    session.awareness = createAwareness(session, client.transport);
    client.transport.listen('settled', () => session.awareness.publish());
    client.transport.ready.then(() => {
        session.ready = true;
        session.awareness.publish();
    });
    client.leads = () => client.transport.settled() && session.awareness.isLeader();
    client.session = session;
    return client;
}

test('the first member of a room is settled when it is ready', async () => {
    const bus = createBus();
    const a = member(bus, 1, 50);
    bus.join(a);
    await bus.run(2000);
    assert.equal(a.transport.settled(), true);
    assert.equal(a.leads(), true);
    bus.destroy();
});

test('a new member with the lowest client ID does not lead before it has the state of the others', async () => {
    const bus = createBus();
    const a = member(bus, 1, 50);
    bus.join(a);
    await bus.run(2000);

    // B's ID is lower. The awareness states of A do not arrive yet.
    const b = member(bus, 2, 10);
    bus.drop = (message, from) => message.t === 'aw' && from === a;
    bus.join(b);
    await bus.run(1000);
    assert.equal(await b.transport.ready.then(() => true), true, 'B is ready');
    assert.equal(b.session.awareness.states().length, 0, 'B has no state of A');
    assert.equal(b.transport.settled(), false);
    assert.equal(b.leads(), false, 'B does not lead');
    assert.equal(a.leads(), true, 'A leads on: it does not count B yet');
    assert.ok(bus.sent('aw', b).length > 0 && bus.sent('aw', b).every((message) => message.r !== 1), "B's states do not say that it is ready");

    // A's state arrives: B is settled, tells the room, and takes the lead.
    bus.drop = null;
    a.session.awareness.publish();
    await bus.run(300);
    assert.equal(b.transport.settled(), true);
    assert.equal(b.leads(), true);
    assert.equal(a.leads(), false, 'exactly one leader');
    bus.destroy();
});

test('a new member is settled after the time limit when a member sends no state', async () => {
    const bus = createBus();
    const a = member(bus, 1, 50);
    bus.join(a);
    await bus.run(2000);
    const b = member(bus, 2, 10);
    bus.drop = (message, from) => message.t === 'aw' && from === a;
    bus.join(b);
    await bus.run(SETTLE_WAIT - 1000);
    assert.equal(b.transport.settled(), false);
    await bus.run(2000);
    assert.equal(b.transport.settled(), true);
    assert.equal(b.leads(), true, 'B knows of no other member');
    bus.destroy();
});

test('a member cannot send `settled` to another page', async () => {
    const bus = createBus();
    const a = member(bus, 1, 50);
    bus.join(a);
    await bus.run(2000);
    const b = member(bus, 2, 10);
    bus.drop = (message, from) => message.t === 'aw' && from === a;
    let fired = 0;
    b.transport.listen('settled', () => fired++);
    bus.join(b);
    await bus.run(500);
    b.handlers.message({ t: 'settled', c: 50 }, '1');
    assert.equal(fired, 0);
    bus.destroy();
});

test('a second tab of the same user does not lead before it has the state of the first tab', async () => {
    const bus = createBus();
    const a = member(bus, 1, 50);
    bus.join(a);
    await bus.run(2000);
    const b = member(bus, 1, 10);
    bus.drop = (message, from) => message.t === 'aw' && from === a;
    bus.join(b);
    await bus.run(1000);
    assert.equal(b.session.ready, true);
    assert.equal(b.transport.settled(), false, 'the member list has no other user, but tab A answered the join');
    assert.equal(b.leads(), false);
    assert.equal(a.leads(), true);
    bus.drop = null;
    a.session.awareness.publish();
    await bus.run(300);
    assert.equal(b.leads(), true);
    assert.equal(a.leads(), false, 'exactly one leader');
    bus.destroy();
});

test('a new member waits for the state of each tab of a user', async () => {
    const bus = createBus();
    const a1 = member(bus, 1, 5);
    bus.join(a1);
    await bus.run(2000);
    const a2 = member(bus, 1, 50);
    bus.join(a2);
    await bus.run(3000);
    assert.equal(a1.leads(), true);
    // Only the state of tab 50 arrives: tab 5 is the leader, and B's ID is between the two.
    const b = member(bus, 2, 10);
    bus.drop = (message, from) => message.t === 'aw' && from === a1;
    bus.join(b);
    await bus.run(1000);
    assert.deepEqual(b.session.awareness.states().map((state) => state.clientId), [50]);
    assert.equal(b.transport.settled(), false);
    assert.equal(b.leads(), false);
    assert.equal(a1.leads(), true);
    bus.drop = null;
    a1.session.awareness.publish();
    await bus.run(300);
    assert.equal(b.transport.settled(), true);
    assert.equal(b.leads(), false);
    assert.equal(a1.leads(), true);
    bus.destroy();
});

test('a tab that says goodbye is not waited for', async () => {
    const bus = createBus();
    const a1 = member(bus, 1, 5);
    bus.join(a1);
    await bus.run(2000);
    const a2 = member(bus, 1, 50);
    bus.join(a2);
    await bus.run(3000);
    const b = member(bus, 2, 10);
    bus.drop = (message, from) => message.t === 'aw' && from === a1 && !message.bye;
    bus.join(b);
    await bus.run(1000);
    assert.equal(b.transport.settled(), false);
    a1.session.awareness.destroy();
    await bus.run(300);
    assert.equal(b.transport.settled(), true);
    bus.destroy();
});
