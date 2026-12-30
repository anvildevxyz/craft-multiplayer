// Unit tests for the watch role in the transport: a watcher sends no document update and answers
// no hello; the other pages drop every document update of a watcher, take its awareness, and do not wait
// for a watcher's answer.
// Run: node tests/unit/watch.test.mjs

import assert from 'node:assert/strict';
import { test, mock } from 'node:test';
import * as Y from 'yjs';
import { createBus, useFakeTime } from './fake-bus.mjs';

useFakeTime();

const SEP = '\u001f';
const WATCHER = { role: 'watch', protected: { '**': 'readonly', 'element:*|**': 'readonly' } };
const base64 = (update) => Buffer.from(update).toString('base64');

/** A ready room: the editor (user 1, client 10) and a watcher (user 3, client 30). */
async function room() {
    const bus = createBus();
    const editor = bus.client(1, { clientId: 10 });
    const watcher = bus.client(3, { clientId: 30, member: WATCHER });
    bus.join(editor);
    await bus.run(2000);
    bus.join(watcher);
    await bus.run(500);
    assert.ok(await watcher.transport.ready);
    const rejected = [];
    editor.transport.listen('rejected', (event) => rejected.push(event));
    return { bus, editor, watcher, rejected };
}

test('the watcher sees the live content and sends no document update', async () => {
    const { bus, editor, watcher } = await room();
    editor.doc.getMap('form-values').set(`["title"]${SEP}`, 'live');
    await bus.run(200);
    assert.equal(watcher.doc.getMap('form-values').get(`["title"]${SEP}`), 'live', 'the watcher gets the live content');
    // A change in the watcher's own document (its page writes none) does not leave the page.
    watcher.doc.getMap('form-values').set(`["fields","subtitle"]${SEP}`, 'by the watcher');
    await bus.run(500);
    assert.equal(bus.sent('upd', watcher).length + bus.sent('sync', watcher).length, 0);
    assert.equal(editor.doc.getMap('form-values').has(`["fields","subtitle"]${SEP}`), false);
    bus.destroy();
});

test("every document update of a watcher is dropped; the watcher's awareness is taken", async () => {
    const warn = mock.method(console, 'warn', () => {});
    const { bus, editor, watcher, rejected } = await room();
    const awareness = [];
    editor.transport.listen('aw', (message) => awareness.push(message));
    watcher.channel.send({ t: 'aw', c: 30, u: { id: 3 }, s: { p: '["title"]', sc: 'page' }, o: ['page'], r: 1 });
    await bus.run(100);
    assert.equal(awareness.length, 1, 'the awareness of a watcher arrives');

    // A forged update, also of a root that is not a field.
    const forged = new Y.Doc();
    forged.clientID = 30;
    forged.getMap('authors').set('30', { u: 3, x: [] });
    watcher.channel.send({ t: 'upd', c: 30, m: 900, i: 0, n: 1, us: 1, d: base64(Y.encodeStateAsUpdate(forged)) });
    await bus.run(200);
    assert.equal(editor.doc.getMap('authors').has('30'), false, 'the update of a watcher does not arrive');
    assert.deepEqual(rejected.map((event) => event.userId), ['3']);
    warn.mock.restore();
    bus.destroy();
});

test('a member who joins a room with only a watcher does not wait for its answer', async () => {
    const bus = createBus();
    const watcher = bus.client(3, { clientId: 5, member: WATCHER });
    bus.join(watcher);
    await bus.run(2000);
    const editor = bus.client(1, { clientId: 10 });
    bus.join(editor);
    await bus.run(3000);
    let ready = false;
    editor.transport.ready.then(() => (ready = true));
    await bus.run(100);
    assert.equal(ready, true, 'the editor is ready without an answer of the watcher');
    assert.equal(bus.sent('sync', watcher).length, 0, 'the watcher answers no hello');
    bus.destroy();
});

test('a watcher waits for the state of an editor in the room; it does not fill the room itself', async () => {
    const bus = createBus();
    const editor = bus.client(1, { clientId: 50 });
    const watcher = bus.client(3, { clientId: 5, member: WATCHER });
    // Both join at the same time: the watcher has the lower client ID, but does not break the tie.
    bus.join(editor, watcher);
    let watcherReady = null;
    watcher.transport.ready.then((result) => (watcherReady = result));
    await bus.run(3000);
    assert.equal((await editor.transport.ready).seed, true, 'the editor fills the room');
    editor.doc.getMap('form-values').set(`["title"]${SEP}`, 'seed');
    await bus.run(3000);
    assert.deepEqual(watcherReady, { seed: false }, 'the watcher takes the state of the editor');
    assert.equal(watcher.doc.getMap('form-values').get(`["title"]${SEP}`), 'seed');
    bus.destroy();
});

test('an editor who fills the room again tells the watchers: a ready watcher starts again', async () => {
    const { bus, editor, watcher } = await room();
    const reseeds = [];
    watcher.transport.listen('reseed', (message) => reseeds.push(message.c));
    // The editor reloads the page: a new client sees only the watcher and fills the room from its form.
    bus.leave(editor);
    await bus.run(100);
    const again = bus.client(1, { clientId: 11 });
    bus.join(again);
    await bus.run(3000);
    assert.equal((await again.transport.ready).seed, true);
    assert.deepEqual(reseeds, [11], 'the watcher starts its session again');
    bus.destroy();
});

test("an answer with the earlier changes of a member who is a watcher now is not dropped", async () => {
    const warn = mock.method(console, 'warn', () => {});
    const bus = createBus();
    const a = bus.client(1, { clientId: 10 });
    const b = bus.client(2, { clientId: 20 });
    bus.join(a, b);
    await bus.run(3000);
    b.doc.getMap('form-values').set(`["title"]${SEP}`, 'by B');
    await bus.run(200);
    assert.equal(a.doc.getMap('form-values').get(`["title"]${SEP}`), 'by B');
    // B loses the right to save and joins again as a watcher (the server's member data change).
    b.member = WATCHER;
    bus.leave(b);
    bus.join(b);
    await bus.run(200);
    // A new member joins: A's answer holds B's earlier change.
    const c = bus.client(4, { clientId: 40 });
    bus.join(c);
    // The new member knows B's client only as a watcher's.
    b.channel.send({ t: 'aw', c: 20, u: { id: 2 }, s: null, o: ['page'], r: 1 });
    await bus.run(3000);
    assert.equal(c.doc.getMap('form-values').get(`["title"]${SEP}`), 'by B', 'the new member gets the earlier change');
    warn.mock.restore();
    bus.destroy();
});
