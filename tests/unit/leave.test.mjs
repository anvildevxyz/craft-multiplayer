// Unit test for leaving a room: the last local changes go out, unless the server revoked this user.
// Run: node tests/unit/leave.test.mjs

import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { connect } from '../../resources/js/transport.js';

// The transport sends status events to the document.
globalThis.document ??= new EventTarget();
// No tabs of one browser here (tabs.js): Node's own BroadcastChannel would keep the process open.
globalThis.BroadcastChannel = undefined;

/** A transport in a room with one other user, on a fake channel that records what it sends. */
async function inRoom() {
    let handlers = null;
    const sent = [];
    const leaves = [];
    const channel = { chunk: 6000, send: (message) => sent.push(message.t), idle: () => true, onDrain() {}, leave: (options) => leaves.push(options) };
    const open = (craft, room, h) => {
        handlers = h;
        return Promise.resolve({ channel, mode: 'echo' });
    };
    const doc = new Y.Doc();
    const transport = connect({ doc, context: { room: 'multiplayer.entry.5.1', userId: 1 } }, {}, open);
    await Promise.resolve();
    handlers.here([{ id: 1, name: 'me' }, { id: 2, name: 'other' }]);
    // Another member answers the hello: this client is ready.
    const other = new Y.Doc();
    const b64 = (bytes) => Buffer.from(bytes).toString('base64');
    handlers.message({ t: 'sync', c: 99, to: doc.clientID, m: 1, i: 0, n: 1, d: b64(Y.encodeStateAsUpdate(other)), sv: b64(Y.encodeStateVector(other)) }, '2');
    await transport.ready;
    sent.length = 0;
    // A local change that waits in the batch (40 ms).
    doc.getText('t').insert(0, 'last words');
    return { transport, sent, leaves };
}

{
    const { transport, sent, leaves } = await inRoom();
    transport.destroy();
    assert.ok(sent.includes('upd'), `a normal leave sends the batched change (${sent})`);
    assert.deepEqual(leaves, [{ flush: true }], 'and lets the channel send what waits');
}
{
    const { transport, sent, leaves } = await inRoom();
    transport.destroy({ flush: false });
    assert.ok(!sent.includes('upd'), `a leave after a revoke sends no change (${sent})`);
    assert.deepEqual(leaves, [{ flush: false }], 'and tells the channel to drop what waits');
}
console.log('leave: all checks passed');
