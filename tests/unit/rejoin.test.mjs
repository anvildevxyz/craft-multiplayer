// Unit tests for a page whose document does not have the room's history when its channel joins again:
// a page that edits alone after a failed join, and a ready page that comes back to a room that
// another member filled again. Neither may merge with the room: the content would be there twice.
// Run: node tests/unit/rejoin.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as Y from 'yjs';
import { toBase64 } from '../../resources/js/bytes.js';
import { createBus, useFakeTime } from './fake-bus.mjs';

useFakeTime();

/** A client that joins an empty room, becomes the seed, and fills the room with `text`. */
async function seedWith(bus, client, text) {
    bus.join(client);
    await bus.run(2000);
    assert.deepEqual(await client.transport.ready, { seed: true });
    client.doc.getText('t').insert(0, text);
    await bus.run(200);
}

test('a page that edits alone after a failed join does not merge when the channel joins again', async () => {
    const bus = createBus();
    const member = bus.client(1, { clientId: 10 });
    await seedWith(bus, member, 'Content');

    // The auth request of the page fails one time: it edits alone, with its own seed.
    const page = bus.client(2, { clientId: 20 });
    const states = [];
    const onStatus = (event) => states.push(event.detail.state);
    document.addEventListener('multiplayer:status', onStatus);
    page.handlers.error({ status: 500 });
    assert.deepEqual(await page.transport.ready, { seed: true });
    page.doc.getText('t').insert(0, 'Content');
    assert.deepEqual(page.leaves, [{ flush: false }], 'the page leaves its channel');
    assert.equal(page.transport.mode(), null, 'the page is in no room');

    // The WebSocket connects again and the auth passes: the channel would join.
    const before = bus.log.length;
    bus.join(page);
    await bus.run(5000);
    page.doc.getText('t').insert(0, 'More ');
    await bus.run(3000);
    document.removeEventListener('multiplayer:status', onStatus);

    assert.deepEqual(bus.log.slice(before).filter((entry) => entry.from === page), [], 'the page sends nothing');
    assert.equal(member.text(), 'Content', 'the room has its content once');
    assert.equal(page.text(), 'More Content', 'the page keeps its own content');
    assert.equal(states.at(-1), 'error', 'the bar still says that the page cannot join');
    bus.destroy();
});

/**
 * A room that is filled again: `a` is alone and ready, and goes offline. `b` finds an empty room and fills it
 * again from its form. Then `a` is back. Returns the two clients; `restarted` counts the calls of a's
 * `restarted` listeners.
 */
async function roomFilledAgain(bus) {
    const a = bus.client(1, { clientId: 10 });
    await seedWith(bus, a, 'Content');
    a.online = false;
    bus.leave(a);

    const b = bus.client(2, { clientId: 20 });
    await seedWith(bus, b, 'Content');

    a.restarted = 0;
    a.transport.listen('restarted', () => a.restarted++);
    return { a, b };
}

test('a ready page that comes back to a room that was filled again does not merge with it', async () => {
    const bus = createBus();
    const { a, b } = await roomFilledAgain(bus);
    a.online = true;
    bus.join(a);
    await bus.run(3000);
    assert.equal(a.restarted, 0, 'the page waits for a member of its own room');
    await bus.run(3000);

    assert.equal(b.text(), 'Content', 'the room has its content once');
    assert.equal(a.text(), 'Content', 'the page keeps its own content');
    assert.equal(a.restarted, 1, 'the page learns that the room started again');
    assert.equal(a.transport.mode(), null, 'the page left the room');
    assert.deepEqual(await b.transport.ready, { seed: true });

    // What the page writes after that stays on the page.
    const before = bus.log.length;
    a.doc.getText('t').insert(0, 'More ');
    b.doc.getText('t').insert(7, ' of the room');
    await bus.run(5000);
    assert.deepEqual(bus.log.slice(before).filter((entry) => entry.from === a), []);
    assert.equal(b.text(), 'Content of the room');
    assert.equal(a.text(), 'More Content');
    assert.equal(bus.sent('hello', b).length, 1, 'the member of the room holds no update of the page: it does not ask again');
    bus.destroy();
});

test('an update of a page with the history of an earlier room is dropped, and the page is told', async () => {
    const bus = createBus();
    const { a, b } = await roomFilledAgain(bus);
    // The hello of the page is lost; its first message in the room is an update.
    bus.drop = (message, from) => from === a && message.t === 'hello';
    a.online = true;
    bus.join(a);
    a.doc.getText('t').insert(7, ' typed offline');
    await bus.run(6000);

    assert.equal(b.text(), 'Content');
    assert.equal(b.doc.store.pendingStructs, null, 'the member holds no update of the page');
    assert.equal(a.restarted, 1);
    assert.equal(a.text(), 'Content typed offline');
    bus.destroy();
});

test('both pages edit when the page comes back: only the page that came back leaves', async () => {
    const bus = createBus();
    const { a, b } = await roomFilledAgain(bus);
    let restarted = 0;
    b.transport.listen('restarted', () => restarted++);
    a.online = true;
    bus.join(a);
    a.doc.getText('t').insert(7, ' of a');
    b.doc.getText('t').insert(7, ' of b');
    await bus.run(6000);
    assert.equal(a.restarted, 1);
    assert.equal(restarted, 0, 'the member of the room goes on');
    assert.deepEqual([a.text(), b.text()], ['Content of a', 'Content of b']);
    bus.destroy();
});

test('a member that fills the room next to a ready member that was silent leaves; the older room goes on', async () => {
    const bus = createBus();
    const a = bus.client(1, { clientId: 10 });
    await seedWith(bus, a, 'Content');
    a.restarted = 0;
    a.transport.listen('restarted', () => a.restarted++);

    // The new member hears nothing from the ready member for 12 s, and fills the room itself.
    const b = bus.client(2, { clientId: 20 });
    let restarted = 0;
    b.transport.listen('restarted', () => restarted++);
    bus.drop = (message, from, to) => to === b;
    bus.join(b);
    await bus.run(14000);
    assert.deepEqual(await b.transport.ready, { seed: true });
    b.doc.getText('t').insert(0, 'Content');
    await bus.run(200);
    assert.equal(a.text(), 'Content', 'the ready member drops the update of the other room');

    // The ready member tells a client of another room its room ID at most every 4 s.
    await bus.run(5000);
    bus.drop = null;
    b.doc.getText('t').insert(7, ' again');
    await bus.run(3000);
    assert.equal(restarted, 1, 'the page of the newer room leaves');
    assert.equal(a.restarted, 0);
    assert.equal(a.text(), 'Content');
    assert.equal(a.doc.store.pendingStructs, null);
    bus.destroy();
});

test('a watcher with the history of an earlier room starts again; the editors go on', async () => {
    const bus = createBus();
    const editor = bus.client(1, { clientId: 10 });
    await seedWith(bus, editor, 'Content');
    const watcher = bus.client(5, { clientId: 30, member: { role: 'watch' } });
    bus.join(watcher);
    await bus.run(500);
    assert.deepEqual(await watcher.transport.ready, { seed: false });

    // The editor leaves, another editor fills the room again while the watcher is offline.
    watcher.online = false;
    bus.leave(watcher);
    editor.transport.destroy();
    const next = bus.client(2, { clientId: 20 });
    await seedWith(bus, next, 'Content');
    let reseeds = 0;
    let restarted = 0;
    watcher.transport.listen('reseed', () => reseeds++);
    next.transport.listen('restarted', () => restarted++);
    watcher.online = true;
    bus.join(watcher);
    await bus.run(3000);
    assert.equal(reseeds, 1, 'the watcher starts its session again');
    assert.equal(restarted, 0, 'a watcher never stops an editor');
    assert.equal(next.text(), 'Content');
    bus.destroy();
});

test('a watcher that stayed in the room and lost the message of the new seed starts again', async () => {
    const bus = createBus();
    const watcher = bus.client(5, { clientId: 30, member: { role: 'watch' } });
    bus.join(watcher);
    await bus.run(2000);
    assert.deepEqual(await watcher.transport.ready, { seed: true }, 'a watcher alone shows its own form');
    let reseeds = 0;
    watcher.transport.listen('reseed', () => reseeds++);
    bus.drop = (message) => message.t === 'seeded';
    const editor = bus.client(1, { clientId: 10 });
    await seedWith(bus, editor, 'Content');
    assert.equal(reseeds, 1, 'the first update of the editor shows the watcher the room of the editor');
    bus.destroy();
});

test('a reconnect in the same room still merges, also with a page that sends no room ID', async () => {
    const bus = createBus();
    const a = bus.client(1, { clientId: 10 });
    await seedWith(bus, a, 'Content');
    const b = bus.client(2, { clientId: 20 });
    bus.join(b);
    await bus.run(500);
    assert.ok(bus.sent('sync', a).at(-1).rid, 'the answer names the room');
    assert.equal(bus.sent('hello', b).at(-1).rid, undefined, 'a new member knows no room ID yet');

    a.online = false;
    a.doc.getText('t').insert(7, ' offline');
    await bus.run(3000);
    bus.reconnect(a);
    await bus.run(3000);
    assert.equal(bus.sent('hello', a).at(-1).rid, bus.sent('sync', a).at(-1).rid, 'the hello names the same room');
    assert.equal(b.text(), 'Content offline');

    // A page with a script that sends no room ID: the room takes its messages.
    const other = new Y.Doc();
    other.clientID = 77;
    other.getText('u').insert(0, 'no room ID');
    b.handlers.joining({ id: 3, name: 'Three' });
    b.handlers.message({ t: 'upd', c: 77, m: 1, i: 0, n: 1, d: toBase64(Y.encodeStateAsUpdate(other)), us: 1 }, '3');
    assert.equal(b.text('u'), 'no room ID');
    bus.destroy();
});

test('a member cannot send the types that the transport gives to its own listeners', async () => {
    const bus = createBus();
    const a = bus.client(1, { clientId: 10 });
    await seedWith(bus, a, 'Content');
    const heard = [];
    for (const type of ['restarted', 'full', 'reseed', 'rejected', 'leaving']) a.transport.listen(type, () => heard.push(type));
    a.handlers.joining({ id: 3, name: 'Three' });
    for (const type of ['restarted', 'full', 'reseed', 'rejected', 'leaving', 'aw']) a.handlers.message({ t: type, c: 77 }, '3');
    assert.deepEqual(heard, []);
    bus.destroy();
});
