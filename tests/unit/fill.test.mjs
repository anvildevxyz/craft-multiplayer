// Unit tests for who fills a field that Yjs lacks: at the join only the seed, after the join only
// the leader of the field's scope. A field that may not be filled waits for the content, or until this
// member becomes the leader; it never fills after a fixed timeout.
// Run: node tests/unit/fill.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as Y from 'yjs';
import { createAwareness, JOIN_FALLBACK } from '../../resources/js/awareness.js';
import { waitToFill } from '../../resources/js/fill.js';
import { createBus, ROOM, useFakeTime } from './fake-bus.mjs';

useFakeTime();

/**
 * A room of members that are ready: the first one seeds, the others join one by one. Each member has
 * an awareness and a session as cp.js has it ({ seed, readyAt }). Client IDs: the order in `ids`.
 */
async function room(ids) {
    const bus = createBus();
    const members = [];
    for (const [i, clientId] of ids.entries()) {
        const client = bus.client(i + 1, { clientId });
        // As in cp.js: the awareness starts with the session, before the member is ready.
        const session = { doc: client.doc, seed: false, readyAt: null, context: { room: ROOM, userId: i + 1, userName: `u${i + 1}` }, bindings: new Map() };
        const awareness = createAwareness(session, client.transport);
        bus.join(client);
        await bus.run(i === 0 ? 2000 : 500);
        session.seed = (await client.transport.ready).seed;
        session.readyAt = Date.now();
        awareness.publish();
        members.push({ clientId, client, session, awareness, fills: 0, stop: null });
    }
    await bus.run(500);
    /** A member leaves the room, as a closed tab does. */
    const leave = (member) => {
        member.stop?.();
        member.awareness.destroy();
        member.client.transport.destroy();
    };
    const close = () => {
        for (const m of members) m.awareness.destroy();
        bus.destroy();
    };
    return { bus, members, leave, close };
}

/**
 * A CKEditor field appears on a member, as in cp.js (bindEditorsIn): it fills the empty field when it
 * may, else it waits for the content or until it may fill it.
 */
function appear(member, field, { scope = 'page', atJoin = false } = {}) {
    const fragment = member.session.doc.getXmlFragment(field);
    const mayFill = () => member.awareness.mayFill(scope, { atJoin });
    const fill = () => {
        if (fragment.length > 0) return;
        member.fills++;
        const paragraph = new Y.XmlElement('paragraph');
        paragraph.insert(0, [new Y.XmlText('')]);
        fragment.insert(0, [paragraph]);
    };
    if (fragment.length === 0 && !mayFill()) {
        member.stop = waitToFill(fragment, mayFill, (now) => now && fill());
        return;
    }
    fill();
}

const paragraphs = (member, field) => member.session.doc.getXmlFragment(field).length;

test('the seed leaves; a field that appears later gets one initial content, from the leader', async () => {
    // A (30) seeds; B (10) leads after A leaves; C (20).
    const { bus, members, leave, close } = await room([30, 10, 20]);
    const [a, b, c] = members;
    assert.equal(a.session.seed, true);
    leave(a);
    await bus.run(500);
    // A new Matrix block with a CKEditor field appears on B and C.
    const field = 'fields.matrix.entries.u1.fields.body';
    appear(c, field);
    appear(b, field);
    await bus.run(1000, 50);
    assert.deepEqual([b.fills, c.fills], [1, 0], 'only the leader fills it');
    assert.deepEqual([paragraphs(b, field), paragraphs(c, field)], [1, 1], 'one paragraph on all screens');
    await bus.run(30000, 500);
    assert.equal(c.fills, 0, 'C never fills it after a timeout');
    close();
});

test('the leader leaves while a field waits: the new leader fills it, once', async () => {
    const { bus, members, leave, close } = await room([30, 10, 20, 40]);
    const [, b, c, d] = members;
    const field = 'fields.later';
    // The field appears on C and D. B (the leader) does not show it yet, then leaves.
    appear(c, field);
    appear(d, field);
    await bus.run(2000, 50);
    assert.equal(paragraphs(c, field), 0, 'C and D wait for the leader');
    leave(b);
    // The others learn of it at once (a `bye`, or the server's `leaving`).
    await bus.run(1000, 50);
    assert.deepEqual([c.fills, d.fills], [1, 0], 'C, the new leader, fills it');
    assert.deepEqual([paragraphs(c, field), paragraphs(d, field)], [1, 1]);
    close();
});

test('a field at the join: the seed fills it; another member waits, and the leader fills it only after JOIN_FALLBACK', async () => {
    const { bus, members, close } = await room([30, 10]);
    const [a, b] = members;
    assert.equal(a.awareness.mayFill('page', { atJoin: true }), true, 'the seed fills the fields at its join');
    assert.equal(b.awareness.mayFill('page', { atJoin: true }), Date.now() - b.session.readyAt >= JOIN_FALLBACK, 'B leads, but waits for the seed first');
    // The seed's form lacks a field that B has at its join.
    const field = 'fields.onlyOnB';
    appear(b, field, { atJoin: true });
    await bus.run(1000, 50);
    assert.equal(b.fills, 0, 'B waits for the seed');
    await bus.run(JOIN_FALLBACK, 50);
    assert.equal(b.fills, 1, 'after JOIN_FALLBACK, the leader fills it');
    assert.equal(a.awareness.mayFill('page', { atJoin: true }), false, 'and the seed no longer may: never both');
    assert.equal(paragraphs(a, field), 1);
    close();
});

test('a field in a slideout: only the slideout leader fills it', async () => {
    const { bus, members, close } = await room([10, 20, 30]);
    const [a, b, c] = members;
    const scope = 'element:9';
    // B and C open the slideout; A, the page leader, does not.
    b.awareness.setScopes(['page', scope], 300);
    c.awareness.setScopes(['page', scope], 300);
    const field = `${scope}|fields.body`;
    appear(c, field, { scope });
    appear(b, field, { scope });
    await bus.run(2000, 50);
    assert.deepEqual([a.fills, b.fills, c.fills], [0, 1, 0], 'B, the lowest client ID of the slideout, fills it');
    assert.deepEqual([paragraphs(a, field), paragraphs(b, field), paragraphs(c, field)], [1, 1, 1]);
    close();
});

test('a waiting field stops waiting as soon as its content arrives, not after a fixed time', async () => {
    const { bus, members, close } = await room([10, 20]);
    const [a, b] = members;
    const field = 'fields.late';
    const fragment = b.session.doc.getXmlFragment(field);
    let doneAt = null;
    let filled = null;
    const start = Date.now();
    waitToFill(fragment, () => false, (fill) => {
        doneAt = Date.now() - start;
        filled = fill;
    });
    await bus.run(300, 10);
    appear(a, field);
    await bus.run(200, 10);
    assert.equal(filled, false, 'the content came from the room');
    assert.ok(doneAt !== null && doneAt < 600, `the wait ended when the content arrived (${doneAt} ms)`);
    close();
});
