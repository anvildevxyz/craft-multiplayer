// Unit tests for a WebSocket channel that leaves, with the real echoChannel() on a fake Echo: an
// error of a room that the page left already, a leave that runs two times, and a channel that asks for
// its subscription again.
// Run: node tests/unit/echo-leave.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as Y from 'yjs';

globalThis.window = new EventTarget();
globalThis.document = Object.assign(new EventTarget(), { currentScript: { src: 'https://cms.test/cpresources/abc/cp-main.js?v=7' }, hidden: false });

// Echo: it records the leaves, the disconnects and the subscriptions, and keeps the callbacks of each room.
let disconnects = 0;
const leaves = [];
const subscribes = [];
const rooms = [];
class FakeEcho {
    constructor() {
        this.connector = { pusher: { connection: { state: 'connected', bind() {}, unbind() {} } } };
    }
    join(name) {
        const room = { name };
        rooms.push(room);
        const presence = {
            here: (fn) => ((room.here = fn), presence),
            error: (fn) => ((room.error = fn), presence),
            joining: () => presence,
            leaving: () => presence,
            listenForWhisper: () => presence,
            listen: () => presence,
            whisper() {},
            subscribe: () => subscribes.push(name),
        };
        return presence;
    }
    leave(name) {
        leaves.push(name);
    }
    disconnect() {
        disconnects++;
    }
}
window.CraftMultiplayerEcho = { Echo: FakeEcho, Pusher: class {} };

const { advance, craft, fakeFetch, useFakeTime } = await import('./fake-bus.mjs');
const { connect } = await import('../../resources/js/transport.js');
fakeFetch(({ action }) => (action === 'config' ? { json: { enabled: true, mode: 'echo', echo: { broadcaster: 'reverb', key: 'k' } } } : { json: { revoked: [] } }));
useFakeTime();

const open = (id) => connect({ doc: new Y.Doc(), context: { room: `multiplayer.entry.${id}.1`, userId: 1 } }, craft);

test('an auth error that arrives after the page left the room does not close the WebSocket of the next room', async () => {
    const first = open(5);
    await advance(50);
    // An Inertia visit to another edit page.
    first.destroy();
    const second = open(6);
    await advance(50);
    rooms[0].error({ type: 'AuthError', status: 403 });
    assert.deepEqual(leaves, ['multiplayer.entry.5.1'], 'one leave for the first room');
    rooms[1].here([{ id: 1 }]);
    await advance(11000);
    assert.equal(disconnects, 0, 'the WebSocket stays open while the second room is open');
    assert.equal(second.mode(), 'echo');
    // A leave that runs two times counts one time.
    second.destroy();
    second.destroy();
    assert.equal(leaves.filter((name) => name === 'multiplayer.entry.6.1').length, 1);
    const third = open(8);
    await advance(11000);
    assert.equal(disconnects, 0, 'a third room keeps the WebSocket open');
    third.destroy();
    await advance(11000);
    assert.equal(disconnects, 1, 'and it closes after the last room left');
});

test('a ready page asks for its subscription again after an error that is not a refusal', async () => {
    const transport = open(7);
    await advance(50);
    const room = rooms.at(-1);
    room.here([{ id: 1 }]);
    await advance(2000);
    assert.deepEqual(await transport.ready, { seed: true });
    room.error({ type: 'AuthError', status: 503 });
    await advance(6000);
    assert.deepEqual(subscribes, ['multiplayer.entry.7.1']);
    assert.equal(leaves.includes('multiplayer.entry.7.1'), false, 'the page keeps its channel');
    transport.destroy();
});
