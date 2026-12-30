// Unit test for revoked members in the transport: their messages are dropped and they are hidden,
// until the server lets them join again.
// Run: node tests/unit/revoked.test.mjs

import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { connect } from '../../resources/js/transport.js';

// The transport sends status events to the document.
globalThis.document ??= new EventTarget();
// No tabs of one browser here (tabs.js): Node's own BroadcastChannel would keep the process open.
globalThis.BroadcastChannel = undefined;

/** A fake channel: the test calls the transport's handlers as the server would. */
function fakeRoom() {
    let handlers = null;
    const open = (craft, room, h) => {
        handlers = h;
        const channel = { chunk: 6000, send() {}, idle: () => true, onDrain() {}, leave() {} };
        return Promise.resolve({ channel, mode: 'echo' });
    };
    return { open, handlers: () => handlers };
}

const room = fakeRoom();
const session = { doc: new Y.Doc(), context: { room: 'multiplayer.entry.5.1', userId: 1 } };
const transport = connect(session, {}, room.open);
await Promise.resolve();
const h = room.handlers();
const ids = () => transport.members().map((m) => String(m.id));
const heard = [];
transport.listen('aw', (message) => heard.push(message.c));
const fromUser7 = (c) => h.message({ t: 'aw', c, u: { id: 7 }, s: null, o: ['page'] }, '7');

h.here([{ id: 1, name: 'me' }, { id: 7, name: 'seven' }]);
fromUser7('before');
assert.deepEqual(heard, ['before'], 'a member\'s message arrives');

h.server({ t: 'revoked', userId: 7 });
fromUser7('revoked');
assert.deepEqual(ids(), ['1'], 'a revoked member is hidden');
assert.deepEqual(heard, ['before'], 'a revoked member\'s message is dropped');

// The server lists everyone on the channel, also a revoked page that never left it: still revoked.
h.here([{ id: 1, name: 'me' }, { id: 7, name: 'seven' }]);
fromUser7('still on the channel');
assert.deepEqual(ids(), ['1'], 'a new member list does not bring a revoked member back');
assert.deepEqual(heard, ['before'], 'and its messages stay dropped');

// The user leaves, gets their access back and joins again: the server checked the new join.
h.leaving({ id: 7, name: 'seven' });
h.joining({ id: 7, name: 'seven' });
fromUser7('back');
assert.deepEqual(ids(), ['1', '7'], 'a member that joins again is listed');
assert.deepEqual(heard, ['before', 'back'], 'and its messages arrive again');

transport.destroy();

// A page that joins after a revoke gets the server's list first: the revoked user is hidden and
// their messages are dropped from the start, though the channel still lists them.
{
    const later = fakeRoom();
    const t2 = connect({ doc: new Y.Doc(), context: { room: 'multiplayer.entry.5.1', userId: 2 } }, {}, later.open);
    await Promise.resolve();
    const h2 = later.handlers();
    const heard2 = [];
    t2.listen('aw', (message) => heard2.push(message.c));
    h2.revoked(['7', '2']);
    h2.here([{ id: 2, name: 'me' }, { id: 7, name: 'seven' }, { id: 8, name: 'eight' }]);
    h2.message({ t: 'aw', c: 'from 7', u: { id: 7 }, s: null, o: ['page'] }, '7');
    h2.message({ t: 'aw', c: 'from 8', u: { id: 8 }, s: null, o: ['page'] }, '8');
    assert.deepEqual(t2.members().map((m) => String(m.id)), ['2', '8'], 'a user on the server\'s list is hidden for a later member; the page\'s own user never is');
    assert.deepEqual(heard2, ['from 8'], 'and their messages are dropped');
    t2.destroy();
}
console.log('revoked: all checks passed');

// A member whom a moderator removed is revoked for the room: hidden, and their messages dropped.
{
    const room = fakeRoom();
    const transport = connect({ doc: new Y.Doc(), context: { room: 'multiplayer.entry.5.1', userId: 1 } }, {}, room.open);
    await Promise.resolve();
    const h = room.handlers();
    const heard = [];
    transport.listen('aw', (message) => heard.push(message.c));
    h.here([{ id: 1, name: 'me' }, { id: 7, name: 'seven' }]);
    h.server({ t: 'removed', userId: 7, by: { id: 1, name: 'me' } });
    h.message({ t: 'aw', c: 'after', u: { id: 7 }, s: null, o: ['page'] }, '7');
    assert.deepEqual(transport.members().map((m) => String(m.id)), ['1'], 'a removed member is hidden');
    assert.deepEqual(heard, [], 'a removed member\'s message is dropped');
    transport.destroy();
}
