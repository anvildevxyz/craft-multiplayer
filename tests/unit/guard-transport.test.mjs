// Unit tests for the UpdateGuard in the transport: a forged update to a protected field is
// dropped, the listeners hear of it once, and the repairs do not ask that member again.
// Run: node tests/unit/guard-transport.test.mjs

import assert from 'node:assert/strict';
import { test, mock } from 'node:test';
import * as Y from 'yjs';
import { createBus, useFakeTime } from './fake-bus.mjs';
import { REMOTE } from '../../resources/js/transport.js';

useFakeTime();

const SEP = '\u001f';
const SUMMARY = `["fields","summary"]${SEP}`;
const TITLE = `["title"]${SEP}`;
const EDITOR = { protected: { 'fields.summary': 'readonly' } };

/** A ready room: admin (user 1, client 10) and editor (user 2, client 20, the summary read-only). */
async function room() {
    const bus = createBus();
    const admin = bus.client(1, { clientId: 10 });
    const editor = bus.client(2, { clientId: 20, member: EDITOR });
    bus.join(admin);
    await bus.run(2000);
    bus.join(editor);
    await bus.run(500);
    assert.ok(await editor.transport.ready);
    const rejected = [];
    admin.transport.listen('rejected', (event) => rejected.push(event));
    return { bus, admin, editor, rejected };
}

test('an update that changes a protected field of its sender is dropped, with one notice', async () => {
    const warn = mock.method(console, 'warn', () => {});
    const { bus, admin, editor, rejected } = await room();
    editor.doc.getMap('form-values').set(TITLE, 'allowed');
    await bus.run(200);
    assert.equal(admin.doc.getMap('form-values').get(TITLE), 'allowed', 'an allowed change arrives');

    editor.doc.getMap('form-values').set(SUMMARY, 'forged');
    await bus.run(200);
    assert.equal(admin.doc.getMap('form-values').has(SUMMARY), false, 'the forged change does not arrive');
    assert.deepEqual(rejected, [{ userId: '2', name: 'User 2', paths: ['fields.summary'] }]);
    assert.ok(
        warn.mock.calls.some((call) => String(call.arguments[0]).includes('user 2') && JSON.stringify(call.arguments[1]) === '["fields.summary"]'),
        'the console names the sender and the fields',
    );

    editor.doc.getMap('form-values').set(TITLE, 'later');
    editor.doc.getMap('form-values').set(SUMMARY, 'forged again');
    await bus.run(200);
    assert.equal(admin.doc.getMap('form-values').get(TITLE), 'allowed', 'later updates of that client are dropped too');
    assert.equal(rejected.length, 1, 'one notice for each user');
    warn.mock.restore();
    bus.destroy();
});

test('the repairs do not ask a rejected member again and again', async () => {
    const warn = mock.method(console, 'warn', () => {});
    const info = mock.method(console, 'info', () => {});
    const { bus, admin, editor } = await room();
    editor.doc.getMap('form-values').set(SUMMARY, 'forged');
    await bus.run(200);
    const hellos = bus.sent('hello', admin).length;
    // The editor goes on: its updates build on the dropped one, and its beats name higher numbers.
    for (let i = 0; i < 5; i++) {
        editor.doc.getMap('form-values').set(TITLE, `edit ${i}`);
        await bus.run(3000);
    }
    assert.equal(bus.sent('pull', admin).length, 0, 'no pull to the rejected member');
    assert.equal(bus.sent('hello', admin).length, hellos, 'the gap check does not ask the room');
    assert.equal(bus.sent('sync').filter((message) => message.to === admin.doc.clientID).length, 0, 'no sync answers for the admin');
    warn.mock.restore();
    info.mock.restore();
    bus.destroy();
});

test('the gap check does not ask the room for updates that wait only for a rejected client', async (t) => {
    t.mock.method(console, 'warn', () => {});
    t.mock.method(console, 'info', () => {});
    const { bus, admin, editor } = await room();
    const other = bus.client(3, { clientId: 30 });
    bus.join(other);
    await bus.run(500);
    // The admin rejects the forged update. The third member gets it outside the room, and changes the
    // same value: its update builds on the forged one, so it waits in the admin's document for ever.
    let forged;
    editor.doc.once('update', (update) => (forged = update));
    bus.drop = (message, from, to) => from === editor && to === other;
    editor.doc.getMap('form-values').set(SUMMARY, 'forged');
    await bus.run(200);
    bus.drop = null;
    Y.applyUpdate(other.doc, forged, REMOTE);
    other.doc.getMap('form-values').set(SUMMARY, 'on top');
    await bus.run(200);
    assert.ok(admin.doc.store.pendingStructs?.missing.has(20), 'the update waits for the rejected client');
    const hellos = bus.sent('hello', admin).length;
    await bus.run(10_000);
    assert.equal(bus.sent('hello', admin).length, hellos, 'the gap check does not ask the room');
    bus.destroy();
});

test('the gap check still asks the room for an allowed update of a client that the guard rejected later', async (t) => {
    t.mock.method(console, 'warn', () => {});
    t.mock.method(console, 'info', () => {});
    const { bus, admin, editor } = await room();
    const other = bus.client(3, { clientId: 30 });
    bus.join(other);
    await bus.run(500);
    // The editor's allowed change is lost on the way to the admin. The third member changes it again.
    bus.drop = (message, from, to) => from === editor && to === admin && message.t === 'upd';
    editor.doc.getMap('form-values').set(TITLE, 'allowed');
    await bus.run(200);
    bus.drop = null;
    other.doc.getMap('form-values').set(TITLE, 'on top');
    await bus.run(200);
    // Then the admin rejects the editor's client.
    editor.doc.getMap('form-values').set(SUMMARY, 'forged');
    await bus.run(200);
    assert.notEqual(admin.doc.getMap('form-values').get(TITLE), 'on top', 'the change waits for the lost one');
    await bus.run(10_000);
    assert.equal(admin.doc.getMap('form-values').get(TITLE), 'on top', 'the room sends the lost change');
    assert.equal(admin.doc.getMap('form-values').has(SUMMARY), false, 'the forged change does not arrive');
    bus.destroy();
});

test('a rejected client no longer counts as a member that sends messages', async (t) => {
    t.mock.method(console, 'warn', () => {});
    const { bus, admin, editor } = await room();
    assert.notEqual(admin.transport.lastSeen(20), undefined, 'the editor sends messages');
    editor.doc.getMap('form-values').set(SUMMARY, 'forged');
    await bus.run(200);
    assert.equal(admin.transport.lastSeen(20), undefined, 'the rejected client is not seen');
    // Its later messages (updates, beats, awareness) do not keep its state: it cannot lead (awareness.js).
    editor.doc.getMap('form-values').set(TITLE, 'later');
    await bus.run(5000);
    assert.equal(admin.transport.lastSeen(20), undefined, 'its later messages do not count');
    bus.destroy();
});

test("a sync answer that holds another member's change of the field is accepted", async () => {
    const { bus, admin, editor } = await room();
    admin.doc.getMap('form-values').set(SUMMARY, 'by the admin');
    await bus.run(200);
    assert.equal(editor.doc.getMap('form-values').get(SUMMARY), 'by the admin');

    // The admin's answer is lost: the editor answers. The late joiner knows no client of the admin yet.
    const late = bus.client(3, { clientId: 30 });
    bus.drop = (message, from) => from === admin && message.t === 'sync';
    bus.join(late);
    await bus.run(4000);
    bus.drop = null;
    assert.equal(late.doc.getMap('form-values').get(SUMMARY), 'by the admin', "the editor's answer brings the admin's summary");
    bus.destroy();
});

/** Sends a raw message from a client's channel, as a changed script could. */
const raw = (client, message) => client.channel.send(message);
const base64 = (update) => Buffer.from(update).toString('base64');

test("a message with another member's client ID is dropped, and does not silence that member", async () => {
    const warn = mock.method(console, 'warn', () => {});
    const { bus, admin, editor } = await room();
    const other = bus.client(3, { clientId: 30 });
    bus.join(other);
    await bus.run(1000);
    admin.doc.getMap('form-values').set(TITLE, 'one');
    await bus.run(200);
    assert.equal(other.doc.getMap('form-values').get(TITLE), 'one');

    // The editor sends a forged update in the name of the admin's client.
    const forged = new Y.Doc();
    forged.getMap('form-values').set(SUMMARY, 'forged');
    raw(editor, { t: 'upd', c: admin.doc.clientID, m: 999, i: 0, n: 1, us: 99, d: base64(Y.encodeStateAsUpdate(forged)) });
    await bus.run(200);
    assert.equal(other.doc.getMap('form-values').has(SUMMARY), false, 'the forged update does not arrive');

    admin.doc.getMap('form-values').set(TITLE, 'two');
    await bus.run(200);
    assert.equal(other.doc.getMap('form-values').get(TITLE), 'two', "the admin's updates still arrive");
    warn.mock.restore();
    bus.destroy();
});

test('an answer that passes on a protected change of another member is dropped without blame', async () => {
    const warn = mock.method(console, 'warn', () => {});
    const { bus, admin, editor, rejected } = await room();
    const relay = bus.client(3, { clientId: 30 });
    bus.join(relay);
    await bus.run(1000);
    // A change of the editor's client to the summary, as an old state could hold it.
    const old = new Y.Doc();
    old.clientID = editor.doc.clientID;
    old.getMap('form-values').set(SUMMARY, 'written before');
    raw(relay, { t: 'sync', c: relay.doc.clientID, to: admin.doc.clientID, m: 998, i: 0, n: 1, d: base64(Y.encodeStateAsUpdate(old)), sv: base64(Y.encodeStateVector(relay.doc)) });
    await bus.run(200);
    assert.equal(admin.doc.getMap('form-values').has(SUMMARY), false, 'the answer is dropped');
    assert.deepEqual(rejected, [], 'no notice: the member who passed it on is not blamed');
    assert.ok(warn.mock.calls.some((call) => String(call.arguments[0]).includes('User 2')), 'the console names the author');

    relay.doc.getMap('form-values').set(TITLE, 'from the relay');
    await bus.run(200);
    assert.equal(admin.doc.getMap('form-values').get(TITLE), 'from the relay', "the relaying member's updates still arrive");
    warn.mock.restore();
    bus.destroy();
});

test('an answer that this page did not ask for is dropped', async () => {
    const { bus, admin, editor } = await room();
    await bus.run(61_000, 1000);
    const extra = new Y.Doc();
    extra.getMap('form-values').set(TITLE, 'unasked');
    raw(editor, { t: 'sync', c: editor.doc.clientID, to: admin.doc.clientID, m: 997, i: 0, n: 1, d: base64(Y.encodeStateAsUpdate(extra)), sv: base64(Y.encodeStateVector(editor.doc)) });
    await bus.run(200);
    assert.equal(admin.doc.getMap('form-values').has(TITLE), false);
    bus.destroy();
});
