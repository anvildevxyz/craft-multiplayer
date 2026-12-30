// Unit test for the heartbeat of a page in a WebSocket room: it asks the server every 30
// minutes, stops live editing on a 403, and is not sent with the HTTP relay.
// Run: node tests/unit/keep.test.mjs

import assert from 'node:assert/strict';
import { mock } from 'node:test';
import * as Y from 'yjs';
import { connect } from '../../resources/js/transport.js';

// The transport sends status events to the document, and builds action URLs from the page's location.
globalThis.document ??= new EventTarget();
// No tabs of one browser here (tabs.js): Node's own BroadcastChannel would keep the process open.
globalThis.BroadcastChannel = undefined;
globalThis.location ??= { href: 'https://cms.test/admin/content' };
const craft = { actionUrl: 'https://cms.test/admin/actions', csrfTokenValue: 'token' };
const MINUTE = 60 * 1000;

mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });

/** A transport on a fake channel of `mode`, with a fake fetch that answers `status`. */
async function inRoom(mode, status, json = null, channelProps = {}) {
    const requests = [];
    globalThis.fetch = async (url, options) => {
        requests.push({ url, body: JSON.parse(options.body) });
        return { status, ok: status === 200, json: async () => json };
    };
    const channel = { chunk: 6000, send() {}, idle: () => true, onDrain() {}, leave() {}, ...channelProps };
    let handlers = null;
    const open = (craftArg, room, h) => {
        handlers = h;
        return Promise.resolve({ channel, mode });
    };
    const transport = connect({ doc: new Y.Doc(), context: { room: 'multiplayer.entry.5.1', userId: 1 } }, craft, open);
    await Promise.resolve();
    const revoked = [];
    transport.onServer('revoked', (message) => revoked.push(message.userId));
    const removed = [];
    transport.onServer('removed', (message) => removed.push(message.by?.name));
    return { transport, requests, revoked, removed, handlers };
}
const flush = () => new Promise((resolve) => setImmediate(resolve));

{
    const { transport, requests, revoked } = await inRoom('echo', 200);
    mock.timers.tick(29 * MINUTE);
    assert.equal(requests.length, 0, 'no heartbeat before 30 minutes');
    mock.timers.tick(MINUTE);
    await flush();
    assert.equal(requests.length, 1, 'a heartbeat after 30 minutes');
    assert.equal(requests[0].url, 'https://cms.test/admin/actions/multiplayer/rooms/keep');
    assert.deepEqual(requests[0].body, { room: 'multiplayer.entry.5.1' });
    assert.deepEqual(revoked, [], 'a 200 changes nothing');
    transport.destroy();
    mock.timers.tick(30 * MINUTE);
    await flush();
    assert.equal(requests.length, 1, 'no heartbeat after the page left the room');
}
{
    const { transport, revoked } = await inRoom('echo', 403);
    mock.timers.tick(30 * MINUTE);
    await flush();
    assert.deepEqual(revoked, [1], 'a 403 counts as a revoke of this user');
    transport.destroy();
}
{
    // A moderator removed the user: the 403 says who, and the page gets `removed`.
    const { transport, revoked, removed } = await inRoom('echo', 403, { server: { t: 'removed', userId: 1, by: { id: 2, name: 'Mo' } } });
    mock.timers.tick(30 * MINUTE);
    await flush();
    assert.deepEqual([revoked, removed], [[], ['Mo']], 'a 403 with `removed` is a removal');
    transport.destroy();
}
{
    // Only a removal of this user counts.
    const { transport, revoked, removed } = await inRoom('echo', 403, { server: { t: 'removed', userId: 9 } });
    mock.timers.tick(30 * MINUTE);
    await flush();
    assert.deepEqual([revoked, removed], [[1], []], 'a `removed` for another user is a revoke');
    transport.destroy();
}
{
    const { transport, requests } = await inRoom('http', 200);
    mock.timers.tick(60 * MINUTE);
    await flush();
    assert.equal(requests.length, 0, 'the HTTP relay sends no heartbeat');
    transport.destroy();
}
{
    // A page that fell back to the relay: the channel says its mode, and the relay checks the member.
    const { transport, requests } = await inRoom('echo', 200, null, { mode: 'http', fallback: true });
    mock.timers.tick(60 * MINUTE);
    await flush();
    assert.equal(requests.length, 0, 'a page that fell back to the relay sends no heartbeat');
    transport.destroy();
}
// The heartbeat says the protected fields that this page joined with: the server compares
// them with the user's fields now, so a second tab cannot keep an earlier field policy.
{
    const { transport, requests, handlers } = await inRoom('echo', 200);
    mock.timers.tick(30 * MINUTE);
    await flush();
    assert.deepEqual(requests[0].body, { room: 'multiplayer.entry.5.1' }, 'before the join: no protected fields in the request');

    handlers.here([{ id: 1, name: 'me', protected: { 'fields.price': 'readonly' } }, { id: 2, name: 'other', protected: { 'fields.note': 'hidden' } }]);
    // The presence data of a later join of another member does not change what this page joined with.
    handlers.joining({ id: 2, name: 'other', protected: {} });
    mock.timers.tick(30 * MINUTE);
    await flush();
    assert.deepEqual(requests[1].body, { room: 'multiplayer.entry.5.1', protected: { 'fields.price': 'readonly' } });

    // The channel joins again (a reconnect): the server checked the user again, with other fields.
    handlers.here([{ id: 1, name: 'me', protected: { 'fields.sku': 'hidden' } }]);
    mock.timers.tick(30 * MINUTE);
    await flush();
    assert.deepEqual(requests[2].body.protected, { 'fields.sku': 'hidden' }, 'the fields of the newest join');
    transport.destroy();
}
for (const none of [undefined, [], {}, null]) {
    const { transport, requests, handlers } = await inRoom('echo', 200);
    handlers.here([{ id: 1, name: 'me', ...(none === undefined ? {} : { protected: none }) }]);
    mock.timers.tick(30 * MINUTE);
    await flush();
    assert.deepEqual(requests[0].body, { room: 'multiplayer.entry.5.1', protected: {} }, 'a page that joined with no protected fields sends an empty object');
    assert.equal(JSON.stringify(requests[0].body.protected), '{}');
    transport.destroy();
}
mock.timers.reset();
console.log('keep: all checks passed');
