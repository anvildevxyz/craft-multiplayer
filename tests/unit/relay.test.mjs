// Unit tests for the HTTP relay channel: key replacement, the backoff after failed requests, the
// join again after a 410, and the answers that stop the channel.
// Run: node tests/unit/relay.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { httpChannel } from '../../resources/js/channels.js';
import { advance, craft, fakeFetch, recorder, ROOM, settle, useFakeTime } from './fake-bus.mjs';

useFakeTime();

const MEMBERS = [{ id: 1, name: 'me' }];
const joined = (conn) => ({ json: { conn, cursor: 0, members: MEMBERS } });
const synced = { json: { cursor: 1, members: MEMBERS, messages: [] } };

const syncs = (requests) => requests.filter((request) => request.action === 'sync');

test('a message with the same key replaces the one that waits', async () => {
    const requests = fakeFetch(({ action }) => (action === 'join' ? joined('c1') : synced));
    const { handlers } = recorder();
    const channel = httpChannel({}, craft, ROOM, handlers);
    await settle();
    channel.send({ t: 'aw', v: 1 }, 'aw');
    channel.send({ t: 'upd', d: 'x' });
    channel.send({ t: 'aw', v: 2 }, 'aw');
    await advance(200);
    const sent = syncs(requests).filter((request) => request.body.messages.length);
    assert.equal(sent.length, 1, 'one request');
    assert.deepEqual(sent[0].body.messages, [{ t: 'aw', v: 2 }, { t: 'upd', d: 'x' }]);
    channel.leave({ flush: false });
});

test('failed requests back off: 1, 2, 4, 8, then at most 10 seconds', async () => {
    let fail = true;
    const requests = fakeFetch(({ action }) => (action === 'join' ? joined('c1') : fail ? { status: 500 } : synced));
    const { handlers, calls } = recorder();
    const channel = httpChannel({}, craft, ROOM, handlers);
    await advance(40000, 50);
    const times = syncs(requests).map((request) => request.at);
    const gaps = times.slice(1, 7).map((at, i) => at - times[i]);
    const expected = [1000, 2000, 4000, 8000, 10000, 10000];
    gaps.forEach((gap, i) => assert.ok(gap >= expected[i] && gap <= expected[i] + 50, `gap ${i}: ${gap} ms, expected ${expected[i]}`));
    assert.deepEqual(calls.state.at(-1), ['offline']);
    assert.equal(calls.error.length, 0, 'a 500 does not stop the channel');

    fail = false;
    await advance(11000, 50);
    assert.deepEqual(calls.state.at(-1), ['connected'], 'the next answer connects again');
    channel.leave({ flush: false });
});

test('a 410 joins again and sends the same messages on the new connection', async () => {
    let gone = false;
    const requests = fakeFetch(({ action, body }) => {
        if (action === 'join') return joined(requests.filter((r) => r.action === 'join').length === 1 ? 'c1' : 'c2');
        if (body.messages.length && !gone) {
            gone = true;
            return { status: 410 };
        }
        return synced;
    });
    const { handlers, calls } = recorder();
    const channel = httpChannel({}, craft, ROOM, handlers);
    await settle();
    channel.send({ t: 'upd', d: 'edit' });
    await advance(500);

    const sent = syncs(requests).filter((request) => request.body.messages.length);
    assert.equal(sent.length, 2);
    assert.equal(sent[0].body.conn, 'c1');
    assert.deepEqual(sent[1].body, { room: ROOM, conn: 'c2', cursor: 0, messages: [{ t: 'upd', d: 'edit' }] });
    assert.equal(requests.filter((request) => request.action === 'join').length, 2);
    assert.equal(calls.here.length, 2, 'here runs again: the transport says hello again');
    assert.equal(calls.error.length, 0);
    channel.leave({ flush: false });
});

for (const [step, status] of [['join', 403], ['sync', 401], ['sync', 419]]) {
    test(`a ${status} on ${step} calls error and stops the channel`, async () => {
        const requests = fakeFetch(({ action }) => (action === step ? { status } : action === 'join' ? joined('c1') : synced));
        const { handlers, calls } = recorder();
        const channel = httpChannel({}, craft, ROOM, handlers);
        await advance(100);
        assert.deepEqual(calls.error, [[{ status }]]);
        const count = requests.length;
        channel.send({ t: 'upd', d: 'x' });
        await advance(30000, 100);
        assert.equal(requests.length, count, 'no request after the error');
        channel.leave({ flush: false });
    });
}

test('a 403 with the server message `removed` gives it to error', async () => {
    const removed = { t: 'removed', userId: 1, by: { id: 2, name: 'Mo' } };
    fakeFetch(({ action }) => (action === 'sync' ? { status: 403, json: { server: removed } } : joined('c1')));
    const { handlers, calls } = recorder();
    const channel = httpChannel({}, craft, ROOM, handlers);
    await advance(100);
    assert.deepEqual(calls.error, [[{ status: 403, server: removed }]]);
    channel.leave({ flush: false });
});

test('a member list handler that throws does not lose the messages of that answer', async () => {
    const other = { id: 2, name: 'other' };
    let polls = 0;
    const requests = fakeFetch(({ action }) => {
        if (action === 'join') return joined('c1');
        polls++;
        if (polls === 1) return { json: { cursor: 5, members: [...MEMBERS, other], messages: [{ t: 'upd', d: 'x', uid: 2 }] } };
        return { json: { cursor: 5, members: [...MEMBERS, other], messages: [] } };
    });
    const { handlers, calls } = recorder();
    const warn = console.warn;
    console.warn = () => {};
    const channel = httpChannel({}, craft, ROOM, {
        ...handlers,
        joining() {
            throw new Error('a listener failed');
        },
    });
    await advance(3000);
    console.warn = warn;
    assert.deepEqual(calls.message, [[{ t: 'upd', d: 'x', uid: 2 }, 2]], 'the message of the answer arrives, once');
    assert.ok(!calls.state.some(([state]) => state === 'offline'), 'the channel does not count the answer as a failed request');
    assert.equal(syncs(requests).at(-1).body.cursor, 5);
    channel.leave({ flush: false });
});

test('the join answer names the other relay pages: the channel tells the transport how long their answer can take', async () => {
    const hereOf = async (others, options = {}) => {
        fakeFetch(({ action }) => (action === 'join' ? { json: { conn: 'c1', cursor: 0, members: MEMBERS, others } } : synced));
        const { handlers, calls } = recorder();
        const channel = httpChannel(options, craft, ROOM, handlers);
        await settle();
        channel.leave({ flush: false });
        return calls.here[0];
    };
    assert.deepEqual(await hereOf({ count: 0, age: null }), [MEMBERS, false, null], 'an empty room: no wait');
    assert.deepEqual(await hereOf(undefined), [MEMBERS, false, null], 'a server that does not say');
    // A second tab of the user: the member list has one user. A hidden tab polls every 3 s.
    assert.deepEqual(await hereOf({ count: 1, age: 2 }), [MEMBERS, false, { clients: 1, wait: 8500 }]);
    assert.deepEqual(await hereOf({ count: 2, age: 8 }), [MEMBERS, false, { clients: 2, wait: 8500 }]);
    assert.deepEqual(await hereOf({ count: 1, age: 9 }), [MEMBERS, false, null], 'no page polled for longer than a hidden tab waits: gone');
    assert.deepEqual(await hereOf({ count: 1, age: 20 }, { quiet: 10000 }), [MEMBERS, false, { clients: 1, wait: 34000 }], 'a long pollQuiet: a longer wait');
});
