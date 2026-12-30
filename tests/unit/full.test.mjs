// Unit tests for a full room: the join check before the join (rooms/keep) and the relay join
// answer 403 with `full`. The page then does not join, and its state is `full`: the bar says "This live
// session is full: you edit alone."
// Run: node tests/unit/full.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as Y from 'yjs';
import { httpChannel, openChannel } from '../../resources/js/channels.js';
import { connect } from '../../resources/js/transport.js';
import { advance, craft, createBus, fakeFetch, recorder, ROOM, settle, useFakeTime } from './fake-bus.mjs';

useFakeTime();

const FULL = { status: 403, json: { ok: false, full: true } };

test('rooms/keep says that the room is full: the page does not join', async () => {
    const requests = fakeFetch(({ action }) => (action === 'config' ? { json: { enabled: true, mode: 'http', http: {} } } : action === 'keep' ? FULL : { json: {} }));
    const result = await openChannel(craft, ROOM, recorder().handlers);

    assert.deepEqual(result, { disabled: 'full' });
    assert.deepEqual(requests.map((request) => request.action), ['config', 'keep'], 'no relay join');
});

test('a relay join that the room refuses because it is full gives `full` to error', async () => {
    fakeFetch(({ action }) => (action === 'join' ? FULL : { json: {} }));
    const { handlers, calls } = recorder();
    const channel = httpChannel({}, craft, ROOM, handlers);
    await advance(100);

    assert.deepEqual(calls.error, [[{ status: 403, full: true }]]);
    channel.leave({ flush: false });
});

/** The states that a transport sends for the room, with a channel opener. */
async function statesOf(open) {
    const states = [];
    const listen = (event) => event.detail.room === ROOM && states.push(event.detail.state);
    document.addEventListener('multiplayer:status', listen);
    const transport = connect({ doc: new Y.Doc(), context: { room: ROOM, userId: 1 } }, craft, open);
    await settle();
    await advance(100);
    document.removeEventListener('multiplayer:status', listen);
    transport.destroy();
    return states;
}

test('the transport edits alone with the state `full`: from the join check, and from the relay join', async () => {
    assert.equal((await statesOf(async () => ({ disabled: 'full' }))).at(-1), 'full');
    assert.equal(
        (await statesOf(async (craft, room, handlers) => {
            // The relay's join answer comes after the channel opens.
            setTimeout(() => handlers.error({ status: 403, full: true }), 10);
            return { channel: { chunk: 6000, send() {}, idle: () => true, onDrain() {}, leave() {} }, mode: 'http' };
        })).at(-1),
        'full',
    );
});

test('a member in the room whom a rejoin refuses as full gets `full`, not `revoked`', async () => {
    const bus = createBus();
    const a = bus.client(1);
    bus.join(a);
    await bus.run(5000);
    let ready = false;
    a.transport.ready.then(() => (ready = true));
    await settle();
    assert.equal(ready, true, 'the member is in the room');

    const full = [];
    const revoked = [];
    a.transport.listen('full', () => full.push(1));
    a.transport.onServer('revoked', (message) => revoked.push(message));
    // The relay lost the connection, and the rejoin finds the room full (another editor took the place).
    a.handlers.error({ status: 403, full: true });

    assert.equal(full.length, 1);
    assert.deepEqual(revoked, []);
    bus.destroy();
});

test('rooms/keep refuses the user with 403: the page still gets the revoked users of the answer', async () => {
    fakeFetch(({ action }) => {
        if (action === 'config') return { json: { enabled: true, mode: 'http', http: {} } };
        if (action === 'keep') return { status: 403, json: { ok: false, revoked: [7, '9'] } };
        return { status: 403, json: {} };
    });
    const { handlers, calls } = recorder();
    const revoked = [];
    const result = await openChannel(craft, ROOM, { ...handlers, revoked: (ids) => revoked.push(ids) });
    assert.deepEqual(revoked, [['7', '9']], 'the list of the 403 answer, as texts');
    assert.equal(result.mode, 'http', 'a 403 that is not `full` still joins: the join gets the refusal');
    await advance(100);
    assert.deepEqual(calls.error, [[{ status: 403 }]]);
    result.channel.leave({ flush: false });
});

test('rooms/keep answers 403 with no body: no revoked users, and the page joins', async () => {
    fakeFetch(({ action }) => (action === 'config' ? { json: { enabled: true, mode: 'http', http: {} } } : action === 'keep' ? { status: 403, json: null } : { json: { conn: 'c1', cursor: 0, members: [] } }));
    const revoked = [];
    const result = await openChannel(craft, ROOM, { ...recorder().handlers, revoked: (ids) => revoked.push(ids) });
    assert.deepEqual(revoked, [[]]);
    result.channel.leave({ flush: false });
});
