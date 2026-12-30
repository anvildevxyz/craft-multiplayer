// Unit tests for awareness: the user of a remote state comes from the server's member
// list, and the lowest client ID of the visible members leads until it says goodbye or its state expires.
// Run: node tests/unit/awareness.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAwareness, LABEL_FADE, LABEL_TIME, labelDelay } from '../../resources/js/awareness.js';
import { SCOPE_WAIT } from '../../resources/js/editor-options.js';
import { advance, createBus, useFakeTime } from './fake-bus.mjs';

useFakeTime();

/** Awareness on a transport in a room with users 1 (this page) and 7. */
async function inRoom(clientId = 50) {
    const bus = createBus();
    const page = bus.client(1, { clientId });
    page.handlers.here([{ id: 1, name: 'me' }, { id: 7, name: 'Seven' }]);
    const session = { doc: page.doc, context: { room: 'multiplayer.entry.5.1', userId: 1, userName: 'me' }, bindings: new Map() };
    const awareness = createAwareness(session, page.transport);
    // A state from another client: the transport gives it the sender's user ID, as the server does.
    const state = (c, extra = {}, sender = '7') => page.handlers.message({ t: 'aw', c, u: { id: 7 }, s: null, o: ['page'], r: 1, ...extra }, sender);
    // Another message from another client, for example an update or a beat.
    const message = (m, sender = '7') => page.handlers.message(m, sender);
    const close = () => {
        awareness.destroy();
        page.transport.destroy();
    };
    return { awareness, state, message, close };
}

test('the user of a state comes from the member list, not from the message', async () => {
    const { awareness, state, close } = await inRoom();
    state(70, { u: { id: 2, name: 'Spoofed', short: 'Spoof' } });
    // The member list of this test has no first name for the user.
    assert.deepEqual(awareness.states(), [{ clientId: 70, user: { id: '7', name: 'Seven', short: null }, field: null }]);
    close();
});

test('the lowest client ID leads; a bye or an expired state passes the lead on', async () => {
    const { awareness, state, close } = await inRoom(50);
    assert.equal(awareness.isLeader(), true, 'alone, this client leads');
    state(80);
    assert.equal(awareness.isLeader(), true, 'a higher client ID does not lead');
    state(20);
    state(30);
    assert.equal(awareness.isLeader(), false, 'a lower client ID leads');

    state(20, { bye: true });
    assert.equal(awareness.isLeader(), false, 'after the bye of 20, 30 leads');
    await advance(80000, 1000);
    state(80);
    assert.equal(awareness.isLeader(), false, 'the state of 30 has not expired yet');
    await advance(25000, 1000);
    assert.deepEqual(awareness.states().map((s) => s.clientId), [80], 'the state of 30 expired after 90 s');
    assert.equal(awareness.isLeader(), true, 'and the lead comes to this client');
    close();
});

test('any message from a client keeps its state: an update, a beat or a sync', async () => {
    const { awareness, state, message, close } = await inRoom(50);
    state(30);
    // Only other messages from 30 for 4 minutes: no awareness state.
    for (const t of ['beat', 'upd', 'sync', 'beat', 'upd', 'sync', 'beat', 'upd']) {
        await advance(30000, 1000);
        message({ t, c: 30, us: 1, ...(t === 'sync' ? { to: 99 } : {}) });
    }
    assert.deepEqual(awareness.states().map((s) => s.clientId), [30], 'the state of 30 stays');
    assert.equal(awareness.isLeader(), false, '30 still leads');
    await advance(80000, 1000);
    assert.equal(awareness.states().length, 1, '80 s without a message: the state stays');
    // The heartbeat checks every 15 s.
    await advance(30000, 1000);
    assert.deepEqual(awareness.states(), [], 'after 90 s without any message, the state expires');
    assert.equal(awareness.isLeader(), true);
    close();
});
test('a client that is not ready yet does not lead', async () => {
    const { awareness, state, close } = await inRoom(50);
    state(20, { r: undefined });
    assert.equal(awareness.isLeader(), true, '20 still waits for the room: it cannot fill or fix');
    state(20);
    assert.equal(awareness.isLeader(), false, 'once ready, 20 leads');
    close();
});

test('in a scope, only the clients that have it open count', async () => {
    const { awareness, state, close } = await inRoom(50);
    state(20, { o: ['page'] });
    assert.equal(awareness.isLeader(), false);
    assert.equal(awareness.isLeader('element:9'), true, '20 does not have the slideout open');
    state(20, { o: ['page', 'element:9'] });
    assert.equal(awareness.isLeader('element:9'), false);
    close();
});

/** A fake document of one tab: its `hidden` flag and the `visibilitychange` event. */
function fakePage(hidden = false) {
    return Object.assign(new EventTarget(), { hidden });
}

/** Members on one bus, each with an awareness: [clientId, hidden]. All have the page open. */
function room(list) {
    const bus = createBus();
    const members = list.map(([clientId, hidden], i) => {
        const client = bus.client(i + 1, { clientId });
        const page = fakePage(hidden);
        const session = { doc: client.doc, context: { room: 'multiplayer.entry.5.1', userId: i + 1, userName: `u${i + 1}` }, bindings: new Map() };
        const awareness = createAwareness(session, client.transport, { page });
        return { clientId, client, page, awareness };
    });
    bus.join(...members.map((m) => m.client));
    const hide = (member, hidden) => {
        member.page.hidden = hidden;
        member.page.dispatchEvent(new Event('visibilitychange'));
    };
    const leaders = (scope = null) => members.filter((m) => m.awareness.isLeader(scope)).map((m) => m.clientId);
    const close = () => {
        for (const m of members) m.awareness.destroy();
        bus.destroy();
    };
    return { bus, members, hide, leaders, close };
}

test('a hidden member does not lead while a visible member is there; all hidden: the lowest ID leads', async () => {
    const { bus, members, hide, leaders, close } = room([
        [10, false],
        [20, false],
        [30, false],
    ]);
    const [a, b, c] = members;
    // The members become ready (the join takes some seconds), then tell the others.
    await bus.run(6000, 50);
    for (const m of members) m.awareness.publish();
    await bus.run(500);
    assert.deepEqual(leaders(), [10], 'all visible: the lowest client ID leads');

    hide(a, true);
    await bus.run(100);
    assert.deepEqual(leaders(), [20], 'the leader tab is hidden: the next visible member leads');

    hide(b, true);
    await bus.run(100);
    assert.deepEqual(leaders(), [30], 'the only visible member leads, also with the highest ID');

    hide(c, true);
    await bus.run(100);
    assert.deepEqual(leaders(), [10], 'all hidden: the lowest client ID leads');

    hide(b, false);
    await bus.run(100);
    assert.deepEqual(leaders(), [20], 'a tab that is visible again takes the lead');

    hide(a, false);
    await bus.run(100);
    assert.deepEqual(leaders(), [10], 'the lowest visible client ID leads again');
    close();
});

test('a hidden tab whose timers run once a minute keeps its state on the others', async () => {
    const { bus, members, hide, leaders, close } = room([
        [10, false],
        [20, false],
    ]);
    const [a] = members;
    // The members become ready (the join takes some seconds), then tell the others.
    await bus.run(6000, 50);
    for (const m of members) m.awareness.publish();
    await bus.run(500);
    hide(a, true);
    // Chrome throttles the hidden tab: its awareness sends only once a minute.
    let lastSent = Date.now();
    bus.drop = (message, from) => {
        if (from !== a.client || message.t !== 'aw') return false;
        if (Date.now() - lastSent < 60000) return true;
        lastSent = Date.now();
        return false;
    };
    await bus.run(5 * 60000, 1000);
    assert.deepEqual(members[1].awareness.states().map((s) => s.clientId), [10], 'the hidden tab is still in the room');
    assert.deepEqual(leaders(), [20], 'and exactly one member leads: the visible one');
    close();
});

test('two clients open the same slideout at the same time: only one fills it', async () => {
    const { bus, members, leaders, close } = room([
        [20, false],
        [10, false],
        [30, false],
    ]);
    // The members become ready (the join takes some seconds), then tell the others.
    await bus.run(6000, 50);
    for (const m of members) m.awareness.publish();
    await bus.run(500);
    // 20 and 30 open the slideout within 100 ms. 10 does not open it.
    const [first, , second] = members;
    const scope = 'element:9';
    const filled = new Set();
    // Each member asks often if it may fill the slideout, as a locked field does (cp.js).
    const poll = () => {
        for (const m of [first, second]) if (m.awareness.mayFill(scope)) filled.add(m.clientId);
    };
    const open = (m) => m.awareness.setScopes(['page', scope], SCOPE_WAIT);
    open(first);
    await bus.run(100, 10);
    poll();
    assert.deepEqual([...filled], [], 'during the tie-break wait, nobody fills');
    open(second);
    for (let i = 0; i < 50; i++) {
        await bus.run(20, 10);
        poll();
    }
    assert.deepEqual([...filled], [20], 'only the lowest client ID with the slideout open fills it');
    assert.equal(second.awareness.isLeader(scope), false, '30 knows that 20 leads the slideout');
    assert.equal(members[1].awareness.isLeader(), true, '10 still leads the page');
    close();
});

test('for the work on a field, only the members who may change it lead', async () => {
    const { awareness, state, close } = await inRoom(50);
    state(20);
    assert.equal(awareness.isLeader(), false);
    assert.equal(awareness.isLeader(null, (userId) => String(userId) !== '7'), true, 'user 7 has the field protected: this client leads');
    assert.equal(awareness.isLeader(null, () => true), false);
    close();
});

test('a watcher holds no lock: its locks are dropped', async () => {
    const bus = createBus();
    const page = bus.client(1, { clientId: 50 });
    page.handlers.here([{ id: 1, name: 'me' }, { id: 7, name: 'Seven' }, { id: 8, name: 'Eight', role: 'watch', protected: { '**': 'readonly' } }]);
    const session = { doc: page.doc, context: { room: 'multiplayer.entry.5.1', userId: 1, userName: 'me' }, bindings: new Map() };
    const awareness = createAwareness(session, page.transport);
    const lock = { k: 'fields.subtitle', sc: 'page', kind: 'claim', since: Date.now(), until: Date.now() + 60000 };
    page.handlers.message({ t: 'aw', c: 70, s: null, o: ['page'], r: 1, lk: [lock] }, '7');
    page.handlers.message({ t: 'aw', c: 80, s: null, o: ['page'], r: 1, lk: [lock] }, '8');
    const remote = awareness.remote();
    assert.deepEqual(remote.get(70).lk, [lock], 'an editor holds the claim');
    assert.deepEqual(remote.get(80).lk, [], 'the claim of a watcher is dropped');
    awareness.destroy();
    page.transport.destroy();
});

test('a state with a selection of the wrong shape counts as a state without a selection', async () => {
    const { awareness, state, close } = await inRoom();
    const selection = (c) => awareness.remote().get(c).s;
    state(70, { s: { f: 1, a: 'AA==', h: 'AA==' } });
    assert.equal(selection(70), null, 'a CKEditor field path that is not a string');
    state(70, { s: { p: 'x', sc: 5 } });
    assert.equal(selection(70), null, 'a scope that is not a string');
    state(70, { s: { p: ['title'] } });
    assert.equal(selection(70), null, 'a control path that is not a string');
    state(70, { s: 'fields.body' });
    assert.equal(selection(70), null, 'a selection that is not an object');
    state(70, { s: { f: 'fields.body', a: { x: 1 }, h: 7 } });
    assert.deepEqual(selection(70), { f: 'fields.body', a: null, h: null }, 'positions that are not strings');
    state(70, { s: { p: '["title"]', a: 'AA==', h: 'AA==', more: 1 } });
    assert.deepEqual(selection(70), { p: '["title"]', sc: 'page', a: 'AA==', h: 'AA==' }, 'a good selection stays, without unknown fields');
    close();
});

test('a state with open scopes of the wrong shape has the page scope only', async () => {
    const { awareness, state, close } = await inRoom(50);
    state(20, { o: 5 });
    assert.deepEqual(awareness.remote().get(20).o, ['page']);
    assert.doesNotThrow(() => awareness.isLeader('element:9'));
    assert.equal(awareness.isLeader(), false, 'the client still counts for the page');
    state(20, { o: ['page', 7, 'element:9', null] });
    assert.deepEqual(awareness.remote().get(20).o, ['page', 'element:9'], 'only texts are scopes');
    state(20, { lk: [null, 5, { k: 1, sc: 'page' }, { k: 'fields.a', sc: 'page', kind: 'soft', since: 1 }] });
    assert.deepEqual(awareness.remote().get(20).lk, [{ k: 'fields.a', sc: 'page', kind: 'soft', since: 1 }], 'only locks with a text key and scope');
    close();
});

test('a renderer that throws does not stop the renderers after it', async () => {
    const { awareness, state, close } = await inRoom();
    const warn = console.warn;
    const warnings = [];
    console.warn = (...args) => warnings.push(args);
    let drawn = 0;
    awareness.addRenderer(() => {
        throw new Error('a bad selector');
    });
    awareness.addRenderer(() => drawn++);
    state(70, { s: { p: "'", sc: 'page' } });
    await advance(100);
    const before = drawn;
    assert.ok(before > 0, 'the second renderer runs');
    awareness.render();
    awareness.render();
    console.warn = warn;
    assert.equal(drawn, before + 2);
    assert.equal(warnings.length, 1, 'one warning for a renderer that fails at each frame');
    close();
});

test('a selection that cannot be drawn does not stop the other carets and the renderers', async () => {
    const bus = createBus();
    const page = bus.client(1, { clientId: 50 });
    page.handlers.here([{ id: 1, name: 'me' }, { id: 7, name: 'Seven' }]);
    // A fake editor with one tracked editable and its caret layer.
    const layer = { replaceChildren() {}, append() {}, remove() {} };
    const host = { querySelector: () => layer, getBoundingClientRect: () => ({ left: 0, top: 0 }) };
    layer.parentElement = host;
    const editable = { parentElement: host };
    const emitter = { on() {}, off() {} };
    const asked = [];
    const entry = {
        field: 'fields.body',
        editor: { editing: { view: { document: { ...emitter, isFocused: false }, ...emitter } }, model: { document: { selection: emitter } } },
        binding: {
            // As Y.createAbsolutePositionFromRelativePosition() for a position without an item.
            fromRelative(relative) {
                asked.push(relative);
                if (asked.length === 1) throw new TypeError('Cannot read properties of null');
                return null;
            },
        },
    };
    const session = { doc: page.doc, context: { room: 'multiplayer.entry.5.1', userId: 1, userName: 'me' }, bindings: new Map([[editable, entry]]) };
    const awareness = createAwareness(session, page.transport);
    awareness.track(editable, entry);
    let rendered = 0;
    awareness.addRenderer(() => rendered++);
    const warn = console.warn;
    console.warn = () => {};
    page.handlers.message({ t: 'aw', c: 70, s: { f: 'fields.body', a: 'Aw==', h: 'Aw==' }, o: ['page'], r: 1 }, '7');
    page.handlers.message({ t: 'aw', c: 80, s: { f: 'fields.body', a: null, h: null }, o: ['page'], r: 1 }, '7');
    rendered = 0;
    asked.length = 0;
    assert.doesNotThrow(() => awareness.render());
    console.warn = warn;
    assert.equal(asked.length, 3, 'the selection of the second client is drawn after the first one failed');
    assert.equal(rendered, 1, 'the renderers run');
    awareness.destroy();
    page.transport.destroy();
});

test('a state that changes all the time goes out every 300 ms, not only when the changes stop, and not for each change', async () => {
    const { bus, members, close } = room([
        [10, false],
        [20, false],
    ]);
    await bus.run(6000, 50);
    const [a] = members;
    const before = bus.sent('aw', a.client).length;
    // A drag: the selection changes every 20 ms for one second.
    for (let i = 0; i < 50; i++) {
        a.awareness.setLocal({ p: '["title"]', sc: 'page', a: String(i), h: String(i) });
        await bus.run(20, 10);
    }
    const sent = bus.sent('aw', a.client).slice(before);
    // Updates share the channel's rate limit: a state for each change would take their places.
    assert.ok(sent.length >= 3 && sent.length <= 4, `about one state every 300 ms (${sent.length})`);
    await bus.run(100, 10);
    assert.equal(bus.sent('aw', a.client).at(-1).s.a, '49', 'the last state goes out');
    close();
});

test('the name tag of a caret stays in the first line; below it, it fades after the caret came to its place', () => {
    const moved = new Map();
    assert.equal(labelDelay(moved, 70, 'body|a', true, 1000), null, 'the first line has room above: the tag stays');
    // The same place in a lower line (the text above it grew): the time counts from the first draw.
    assert.equal(labelDelay(moved, 70, 'body|a', false, 1500), LABEL_TIME - 500);
    assert.equal(labelDelay(moved, 70, 'body|a', false, 1000 + LABEL_TIME + 100), -100, 'the fade started 100 ms ago');
    assert.equal(labelDelay(moved, 70, 'body|a', false, 1000 + 60000), -LABEL_FADE, 'the tag is gone');
    // The caret moves: the tag shows again. Another client has its own time.
    assert.equal(labelDelay(moved, 70, 'body|b', false, 70000), LABEL_TIME);
    assert.equal(labelDelay(moved, 80, 'body|a', false, 71000), LABEL_TIME);
    assert.equal(labelDelay(moved, 70, 'body|b', false, 71000), LABEL_TIME - 1000);
});
