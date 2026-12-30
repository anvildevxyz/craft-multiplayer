// Unit tests for the relay parts of channels.js: the leave of the HTTP relay channel, the idle
// relay members of the fallback bridge, and a failed config request.
// Run: node tests/unit/channels.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { httpChannel, relayBridge } from '../../resources/js/channels.js';
import { advance, craft, fakeFetch, later, recorder, ROOM, settle, useFakeTime } from './fake-bus.mjs';

useFakeTime();

const MEMBERS = [{ id: 1, name: 'me' }];
const joined = (conn) => ({ json: { conn, cursor: 0, members: MEMBERS } });
const synced = { json: { cursor: 1, members: MEMBERS, messages: [] } };

/** A relay channel that joined; the next sync request with messages waits for the test. */
async function withSyncInFlight() {
    const held = later();
    const requests = fakeFetch(({ action, body }) => {
        if (action === 'join') return joined('c1');
        if (action === 'sync' && body.messages.length && !body.leave) return held.promise;
        return synced;
    });
    const { handlers, calls } = recorder();
    const channel = httpChannel({}, craft, ROOM, handlers);
    await settle();
    channel.send({ t: 'upd', d: 'in flight' });
    await advance(100);
    assert.equal(requests.filter((r) => r.action === 'sync' && r.body.messages.length).length, 1, 'the sync is in flight');
    return { channel, requests, calls, held };
}

test('a leave carries the messages of the sync in flight and the pending ones', async () => {
    const { channel, requests, held } = await withSyncInFlight();
    channel.send({ t: 'upd', d: 'pending' });
    channel.leave();
    const last = requests.at(-1);
    assert.equal(last.action, 'sync');
    assert.equal(last.keepalive, true);
    assert.deepEqual(last.body, { room: ROOM, conn: 'c1', cursor: 1, messages: [{ t: 'upd', d: 'in flight' }, { t: 'upd', d: 'pending' }], leave: true });
    held.resolve(synced);
    await advance(3000);
    assert.equal(requests.at(-1), last, 'no request after the leave');
});

test('a leave with flush: false sends no messages', async () => {
    const { channel, requests, calls, held } = await withSyncInFlight();
    channel.leave({ flush: false });
    const last = requests.at(-1);
    assert.equal(last.action, 'leave');
    assert.deepEqual(last.body, { room: ROOM, conn: 'c1' });
    const messages = calls.message.length;
    held.resolve({ json: { cursor: 2, members: MEMBERS, messages: [{ t: 'upd', uid: 2 }] } });
    await advance(3000);
    assert.equal(calls.message.length, messages, 'the answer of the old sync calls no handler');
});

test('a leave during the join: the join leaves at once and calls no handler', async () => {
    const held = later();
    const requests = fakeFetch(({ action }) => (action === 'join' ? held.promise : synced));
    const { handlers, calls } = recorder();
    const channel = httpChannel({}, craft, ROOM, handlers);
    await settle();
    channel.leave();
    held.resolve(joined('c9'));
    await advance(3000);
    assert.deepEqual(requests.map((r) => r.action), ['join', 'leave']);
    assert.deepEqual(requests[1].body, { room: ROOM, conn: 'c9' });
    assert.equal(requests[1].keepalive, true);
    assert.equal(calls.here.length, 0, 'here is not called');
    assert.deepEqual(calls.state, [['connecting']], 'the state does not change to connected');
});

test('a WebSocket page tells the transport of the relay pages that the peek names, also of a tab of its own user', async (t) => {
    const me = { id: 1, name: 'me' };
    fakeFetch(({ action }) => (action === 'peek' ? { json: { users: [me], others: { count: 1, age: 1 } } } : action === 'join' ? joined('m1') : synced));
    const { handlers, calls } = recorder();
    const bridge = relayBridge({}, craft, ROOM, handlers);
    t.after(() => bridge.leave({ flush: false }));
    bridge.here([me]);
    await settle();
    assert.deepEqual(calls.here, [[[me], false, null], [[me], true, { clients: 1, wait: 8500 }]]);
    // The WebSocket connects again: the page still knows the relay page.
    bridge.here([me]);
    assert.deepEqual(calls.here[2], [[me], false, { clients: 1, wait: 8500 }]);
});

test('each relay member leaves on its own after 60 s without a message', async (t) => {
    const requests = fakeFetch(({ action }) => (action === 'peek' ? { json: { users: [] } } : action === 'join' ? joined('m1') : synced));
    const { handlers, calls } = recorder();
    const bridge = relayBridge({}, craft, ROOM, handlers);
    t.after(() => bridge.leave({ flush: false }));
    bridge.here([{ id: 1, name: 'me' }]);
    const r1 = { id: 5, name: 'R1' };
    const r2 = { id: 6, name: 'R2' };
    const fromRelay = (member) => bridge.forwarded({ from: member, messages: [{ t: 'aw', c: member.id }] });
    fromRelay(r1);
    fromRelay(r2);
    // The same user as a WebSocket member: never a relay join or leave of its own.
    fromRelay({ id: 1, name: 'me' });
    assert.deepEqual(calls.joining, [[r1], [r2]]);

    // R2 sends every 15 s, R1 stops.
    for (let s = 0; s < 5; s++) {
        await advance(15000, 500);
        fromRelay(r2);
    }
    assert.deepEqual(calls.leaving, [[r1]], 'R1 leaves, R2 stays');
    assert.equal(requests.filter((r) => r.action === 'leave' || r.body?.leave).length, 0, 'the mirror stays');

    // R2 stops too: it leaves, and the mirror leaves.
    await advance(75000, 500);
    assert.deepEqual(calls.leaving, [[r1], [r2]]);
    assert.equal(requests.filter((r) => r.action === 'leave').length, 1, 'the mirror leaves');
});

test('when both relay members stop, both leave and the mirror leaves', async (t) => {
    const requests = fakeFetch(({ action }) => (action === 'peek' ? { json: { users: [] } } : action === 'join' ? joined('m1') : synced));
    const { handlers, calls } = recorder();
    const bridge = relayBridge({}, craft, ROOM, handlers);
    t.after(() => bridge.leave({ flush: false }));
    bridge.here([{ id: 1, name: 'me' }]);
    const r1 = { id: 5, name: 'R1' };
    const r2 = { id: 6, name: 'R2' };
    assert.equal(bridge.relayMembers(), false, 'all members are on the WebSocket');
    bridge.forwarded({ from: r1, messages: [] });
    bridge.forwarded({ from: r2, messages: [] });
    assert.equal(bridge.relayMembers(), true, 'the waits of the relay hold now (editor-options.js)');
    await advance(59000, 500);
    assert.deepEqual(calls.leaving, []);
    await advance(16000, 500);
    assert.deepEqual(calls.leaving, [[r1], [r2]]);
    assert.equal(bridge.relayMembers(), false);
    assert.equal(requests.filter((r) => r.action === 'leave').length, 1, 'the mirror leaves');
});

test('a mirror that the relay refused starts again with a later message of a relay member', async (t) => {
    let refuse = true;
    const requests = fakeFetch(({ action }) => {
        if (action === 'peek') return { json: { users: [] } };
        if (action === 'join') return joined(`m${requests.filter((r) => r.action === 'join').length}`);
        return refuse ? { status: 403 } : synced;
    });
    const { handlers } = recorder();
    const warn = console.warn;
    console.warn = () => {};
    t.after(() => (console.warn = warn));
    const bridge = relayBridge({}, craft, ROOM, handlers);
    t.after(() => bridge.leave({ flush: false }));
    bridge.here([{ id: 1, name: 'me' }]);
    const relayMember = { id: 5, name: 'R1' };
    const fromRelay = () => bridge.forwarded({ from: relayMember, messages: [{ t: 'aw', c: 5 }] });
    const joins = () => requests.filter((r) => r.action === 'join').length;
    fromRelay();
    await advance(500);
    assert.equal(joins(), 1, 'the mirror joined, and the relay refused its first request');

    // Each message of a relay member would start the mirror again: at most one join in 10 s.
    for (let i = 0; i < 5; i++) {
        fromRelay();
        await advance(1000);
    }
    assert.equal(joins(), 1, 'no new join at once');

    refuse = false;
    await advance(10000, 500);
    fromRelay();
    await advance(500);
    assert.equal(joins(), 2, 'the mirror starts again');
    bridge.send({ t: 'upd', d: 'for the relay members' });
    await advance(500);
    const copied = requests.filter((r) => r.action === 'sync' && r.body.conn === 'm2').flatMap((r) => r.body.messages);
    assert.deepEqual(copied, [{ t: 'upd', d: 'for the relay members' }], 'the page copies its messages into the relay again');
});

/** A fresh copy of channels.js: its config cache is empty. */
let copies = 0;
const freshChannels = () => import(`../../resources/js/channels.js?copy=${++copies}`);
const enabled = { enabled: true, mode: 'http', kinds: [] };

for (const [name, failure] of [['an HTTP error', { status: 500 }], ['a network error', new Error('offline')]]) {
    test(`after ${name}, a later call loads the config again`, async () => {
        const { loadConfig } = await freshChannels();
        let fail = true;
        const requests = fakeFetch(() => (fail ? failure : { json: enabled }));
        const first = await loadConfig(craft);
        assert.equal(first.enabled, false);
        assert.equal(first.failed, true);
        fail = false;
        await loadConfig(craft);
        assert.equal(requests.length, 1, 'not at once: the next call waits some seconds');
        await advance(10000, 1000);
        assert.deepEqual(await loadConfig(craft), enabled);
        assert.equal(requests.length, 2);
        await loadConfig(craft);
        assert.equal(requests.length, 2, 'a loaded config is kept');
    });
}

test('a disabled config (HTTP 200) is loaded once only', async () => {
    const { loadConfig } = await freshChannels();
    const requests = fakeFetch(() => ({ json: { enabled: false, reason: 'off' } }));
    assert.deepEqual(await loadConfig(craft), { enabled: false, reason: 'off' });
    await advance(120000, 10000);
    await loadConfig(craft);
    assert.equal(requests.length, 1);
});
