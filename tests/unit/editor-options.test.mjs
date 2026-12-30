// Unit tests for the post-fix options of a CKEditor binding (resources/js/editor-options.js): the
// leader of the field's scope writes the post-fixes, and the wait follows the transport.
// Run: node tests/unit/editor-options.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAwareness } from '../../resources/js/awareness.js';
import { FIX_FALLBACK } from '../../resources/js/binding.js';
import { FIX_WAIT_RELAY, SCOPE_WAIT, postFixOptions, scopeWait } from '../../resources/js/editor-options.js';
import * as Y from 'yjs';
import { connect } from '../../resources/js/transport.js';
import { ROOM, craft, createBus, settle, useFakeTime } from './fake-bus.mjs';

useFakeTime();

/** The session of a member with this client ID, and the states of the other members: [clientId, scopes]. */
function member(clientId, others) {
    const bus = createBus();
    const page = bus.client(1, { clientId });
    page.handlers.here([{ id: 1, name: 'me' }, { id: 7, name: 'Seven' }]);
    const session = { doc: page.doc, context: { room: 'multiplayer.entry.5.1', userId: 1, userName: 'me' }, bindings: new Map(), transport: page.transport };
    session.awareness = createAwareness(session, page.transport);
    for (const [c, o] of others) page.handlers.message({ t: 'aw', c, u: { id: 7 }, s: null, o, r: 1 }, '7');
    const close = () => {
        session.awareness.destroy();
        page.transport.destroy();
    };
    // channel: the channel under the transport. A test changes what it reports.
    return { session, close, channel: page.channel };
}

test('a slideout field uses the leader of the slideout, a page field the page leader', () => {
    // A (10) leads the page and does not have the slideout open. B (20) and C (30) co-edit in it.
    const A = [10, ['page']];
    const B = [20, ['page', 'element:9']];
    const C = [30, ['page', 'element:9']];
    const b = member(20, [A, C]);
    const c = member(30, [A, B]);
    const leaders = [b, c].filter(({ session }) => postFixOptions(session, 'element:9').isLeader());
    assert.equal(leaders.length, 1, 'exactly one member with the slideout open leads its fields');
    assert.equal(leaders[0], b, 'the lowest client ID of the slideout');
    for (const { session } of [b, c]) assert.equal(postFixOptions(session, null).isLeader(), false, 'on the page, A leads');
    for (const { session } of [b, c]) assert.equal(postFixOptions(session, undefined).isLeader(), false);
    b.close();
    c.close();
});

test('the wait is read when it is needed: the page on the relay, or a member of the room on the relay', () => {
    let mode = 'echo';
    let relayMembers = false;
    // As transport.relay().
    const session = { transport: { mode: () => mode, relay: () => mode === 'http' || relayMembers } };
    const { fixWait } = postFixOptions(session, null);
    assert.equal(fixWait(), FIX_FALLBACK, 'all members on the WebSocket: the default wait, also with the auto transport');
    assert.equal(scopeWait(session), SCOPE_WAIT);
    relayMembers = true;
    assert.equal(fixWait(), FIX_WAIT_RELAY, 'a member fell back to the relay: its post-fix comes through the relay bridge');
    assert.equal(scopeWait(session), 3000);
    relayMembers = false;
    mode = 'http';
    assert.equal(fixWait(), FIX_WAIT_RELAY, 'after a fallback to the relay, the same binding waits longer');
    assert.equal(postFixOptions({ transport: { mode: () => 'http' } }, null).fixWait(), FIX_WAIT_RELAY, 'the HTTP relay');
});

test('the waits follow the real transport of the room, at the moment a wait starts', async () => {
    // The leader (the lowest client ID): no turn is added to its wait.
    const { session, close, channel } = member(10, [[20, ['page']]]);
    await settle();
    // One binding for the whole visit: the same function gives each wait.
    const { fixWait } = postFixOptions(session, null);
    const waits = () => [fixWait(), scopeWait(session)];
    assert.deepEqual(waits(), [FIX_FALLBACK, SCOPE_WAIT], 'the WebSocket is connected and no member is on the relay: the short waits');
    channel.relayMembers = true;
    assert.deepEqual(waits(), [FIX_WAIT_RELAY, 3000], 'a member fell back to the relay later: the next wait is long');
    channel.relayMembers = false;
    assert.deepEqual(waits(), [FIX_FALLBACK, SCOPE_WAIT], 'the relay member left: short again');
    // As fallbackChannel() after the page's WebSocket did not connect.
    channel.mode = 'http';
    channel.fallback = true;
    assert.deepEqual(waits(), [FIX_WAIT_RELAY, 3000], 'this page fell back to the relay: long');
    close();
});

test('the HTTP relay as the transport keeps the long waits', async () => {
    const channel = { chunk: 6000, send() {}, idle: () => true, onDrain: () => () => {}, rejoin() {}, leave() {} };
    const session = { doc: new Y.Doc(), context: { room: ROOM, userId: 1 } };
    session.transport = connect(session, craft, () => Promise.resolve({ channel, mode: 'http' }), undefined);
    await settle();
    assert.equal(session.transport.mode(), 'http');
    assert.equal(postFixOptions(session, null).fixWait(), FIX_WAIT_RELAY);
    assert.equal(scopeWait(session), 3000);
    session.transport.destroy();
});

test('each member that is not the leader waits one round trip longer than the member before it', () => {
    // A (10) leads, but its page does not have the field: B (20) and C (30) hold the post-fix.
    const A = [10, ['page']];
    const b = member(20, [A, [30, ['page']]]);
    const c = member(30, [A, [20, ['page']]]);
    const wait = ({ session }) => postFixOptions(session, null).fixWait();
    assert.equal(wait(b), FIX_FALLBACK + 300);
    assert.equal(wait(c), FIX_FALLBACK + 600, "B's post-fix arrives before C writes its own");
    // On the relay, a round trip is longer.
    for (const { session } of [b, c]) session.transport = { ...session.transport, relay: () => true };
    assert.equal(wait(c) - wait(b), 3000);
    // The turns have a limit: a large room does not wait without end.
    const many = member(99, [[1], [2], [3], [4], [5], [6], [7], [8]].map(([id]) => [id, ['page']]));
    assert.equal(wait(many), FIX_FALLBACK + 5 * 300);
    for (const m of [b, c, many]) m.close();
});
