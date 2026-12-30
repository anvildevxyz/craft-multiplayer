// Unit tests for the choice of the seed: a new member fills the room only when no ready member
// can be there. A hello of another new member, or of a ready member that reconnects, does not end the
// wait for the room's state.
// Run: node tests/unit/seed.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBus, fakeBrowser, useFakeTime } from './fake-bus.mjs';

useFakeTime();

/** A room with one ready member (user 1) that holds `text`. `browser`: its fake browser (fakeBrowser()). */
async function roomWith(text, clientId = 50, browser = undefined) {
    const bus = createBus();
    const member = bus.client(1, { clientId, browser });
    bus.join(member);
    await bus.run(2000);
    assert.deepEqual(await member.transport.ready, { seed: true });
    member.doc.getText('t').insert(0, text);
    await bus.run(200);
    return { bus, member };
}

/** Notes the `ready` result of a client: { seed } or null while it waits. */
function result(client) {
    const box = { value: null };
    client.transport.ready.then((value) => (box.value = value));
    return box;
}

test('two new members and a slow ready member: neither new member seeds', async () => {
    const { bus, member } = await roomWith('Content');
    const a = bus.client(2, { clientId: 10 });
    const b = bus.client(3, { clientId: 20 });
    const [ra, rb] = [result(a), result(b)];
    // The answers of the ready member are slow (a relay that polls, a rate limit).
    bus.drop = (message, from) => from === member;
    bus.join(a, b);
    await bus.run(5000);
    assert.equal(ra.value, null, 'the lower new member waits: the hello of the other new member is no answer');
    assert.equal(rb.value, null, 'the higher new member waits');

    bus.drop = null;
    await bus.run(6000);
    assert.deepEqual([ra.value, rb.value], [{ seed: false }, { seed: false }]);
    assert.deepEqual([a.text(), b.text()], ['Content', 'Content']);
    bus.destroy();
});

test('new members with no ready member: the lowest client ID seeds after 1.5 s', async () => {
    const bus = createBus();
    const clients = [10, 20, 30].map((clientId, n) => bus.client(n + 1, { clientId }));
    const results = clients.map(result);
    bus.join(...clients);
    await bus.run(1600);
    assert.deepEqual(results[0].value, { seed: true }, 'every other user said hello as a new member: no wait');
    await bus.run(4000);
    assert.deepEqual(results.map((r) => r.value?.seed), [true, false, false]);
    bus.destroy();
});

test('a new member that said hello and left does not end the wait for a slow ready member', async () => {
    const { bus, member } = await roomWith('Content');
    const a = bus.client(2, { clientId: 10 });
    const b = bus.client(3, { clientId: 20 });
    const ra = result(a);
    bus.drop = (message, from) => from === member;
    bus.join(a, b);
    await bus.run(500);
    b.transport.destroy();
    await bus.run(4000);
    assert.equal(ra.value, null);
    bus.drop = null;
    await bus.run(6000);
    assert.deepEqual(ra.value, { seed: false });
    bus.destroy();
});

test('a hello without j of a ready member that reconnects counts as a ready member', async () => {
    const { bus, member } = await roomWith('Content');
    const page = bus.client(2, { clientId: 10 });
    const ready = result(page);
    // Only the hello of the ready member reaches the page: its answers are slow.
    bus.drop = (message, from) => from === member && message.t !== 'hello';
    bus.join(page);
    bus.reconnect(member);
    await bus.run(13000);
    assert.equal(bus.sent('hello', member).at(-1).j, undefined, 'the member says hello without j');
    assert.equal(ready.value, null, 'the page waits for the state of the ready member, also after 12 s');

    bus.drop = null;
    await bus.run(5000);
    assert.deepEqual(ready.value, { seed: false });
    assert.equal(page.text(), 'Content');
    bus.destroy();
});

test('a ready member answers a new member at once when the lower client IDs only said hello', async () => {
    const { bus, member } = await roomWith('Content', 50);
    const a = bus.client(2, { clientId: 10 });
    const b = bus.client(3, { clientId: 20 });
    bus.join(a, b);
    await bus.run(100);
    const answered = bus.sent('sync', member).map((message) => message.to);
    assert.deepEqual(answered.sort(), [10, 20], 'no 0.7 s step for a client that cannot answer');
    bus.destroy();
});

test('a revoked page that stays on the channel does not make a new member wait', async () => {
    const bus = createBus();
    const page = bus.client(1, { clientId: 10 });
    const ready = result(page);
    page.handlers.revoked(['9']);
    page.handlers.here([{ id: 1, name: 'me' }, { id: 9, name: 'revoked' }]);
    await bus.run(2000);
    assert.deepEqual(ready.value, { seed: true }, 'the revoked user cannot answer: the page seeds after 1.5 s');
    bus.destroy();
});

// The channel names pages that the member list does not show as other members, or whose answer can be
// slow (`slow` of `here`): a second tab of the page's own user, a hidden tab on the HTTP relay.

test('a second tab of a user waits for the slow answer of the first tab that the channel names', async () => {
    const { bus, member } = await roomWith('Content');
    const tab = bus.client(1, { clientId: 10, slow: { clients: 1, wait: 8500 } });
    const ready = result(tab);
    // The first tab is hidden: it polls late, and its answer comes after 5 s.
    bus.drop = (message, from) => from === member;
    bus.join(tab);
    await bus.run(5000);
    assert.equal(ready.value, null, 'the second tab does not fill the room after 1.5 s');

    bus.drop = null;
    await bus.run(4000);
    assert.deepEqual(ready.value, { seed: false });
    assert.equal(tab.text(), 'Content');
    tab.doc.getText('t').insert(7, '!');
    await bus.run(500);
    assert.equal(member.text(), 'Content!', 'the two tabs are in one room');
    bus.destroy();
});

test('a page that the channel names and that is gone: the new page fills the room after 12 s', async () => {
    const { bus, member } = await roomWith('Content');
    member.online = false;
    const tab = bus.client(1, { clientId: 10, slow: { clients: 1, wait: 8500 } });
    const ready = result(tab);
    bus.join(tab);
    await bus.run(11000);
    assert.equal(ready.value, null);
    await bus.run(3000);
    assert.deepEqual(ready.value, { seed: true });
    bus.destroy();
});

test('a slow page of another user: the new page waits as long as the channel says, more than 12 s', async () => {
    const { bus, member } = await roomWith('Content');
    // A long pollQuiet: the answer of a hidden tab can take 20 s.
    const page = bus.client(2, { clientId: 10, slow: { clients: 1, wait: 20000 } });
    const ready = result(page);
    bus.drop = (message, from) => from === member;
    bus.join(page);
    await bus.run(15000);
    assert.equal(ready.value, null, 'no seed after 12 s');
    bus.drop = null;
    await bus.run(4000);
    assert.deepEqual(ready.value, { seed: false });
    assert.equal(page.text(), 'Content');
    bus.destroy();
});

test('two tabs of a user that join an empty room together: the page that the channel names is a new member, no wait', async () => {
    const bus = createBus();
    const first = bus.client(1, { clientId: 20 });
    // The relay names the first tab to the second one. The second tab has the lower client ID: it decides.
    const second = bus.client(1, { clientId: 10, slow: { clients: 1, wait: 8500 } });
    const results = [result(first), result(second)];
    bus.join(first);
    bus.join(second);
    await bus.run(5000);
    assert.deepEqual(results.map((r) => r.value), [{ seed: false }, { seed: true }], 'both are ready in 5 s');
    bus.destroy();
});

// A presence channel on the WebSocket names no page of the new page's own user. The pages of one
// browser tell each other on a BroadcastChannel that they are in the room (tabs.js); a ready page in
// another browser shows itself with its first message.

test('a second tab in the same browser waits for the first tab, whose answer comes after 4 s', async () => {
    const browser = fakeBrowser();
    const bus = createBus();
    const first = bus.client(1, { clientId: 50, browser });
    bus.join(first);
    await bus.run(2000);
    first.doc.getText('t').insert(0, 'Content');
    await bus.run(200);
    const tab = bus.client(1, { clientId: 10, browser });
    const ready = result(tab);
    // A slow connection, or a full outbox: nothing of the first tab arrives for 4 s.
    bus.drop = (message, from) => from === first;
    bus.join(tab);
    await bus.run(4000);
    assert.equal(ready.value, null, 'the second tab does not fill the room after 1.5 s');

    bus.drop = null;
    await bus.run(4000);
    assert.deepEqual(ready.value, { seed: false });
    assert.equal(tab.text(), 'Content');
    tab.doc.getText('t').insert(7, '!');
    await bus.run(500);
    assert.equal(first.text(), 'Content!', 'the two tabs are in one room');
    bus.destroy();
});

test('no other page in the browser: the new page fills the room after 1.5 s', async () => {
    const browser = fakeBrowser();
    const bus = createBus();
    const page = bus.client(1, { clientId: 10, browser });
    const ready = result(page);
    bus.join(page);
    await bus.run(1400);
    assert.equal(ready.value, null);
    await bus.run(200);
    assert.deepEqual(ready.value, { seed: true });
    bus.destroy();
});

test('a tab in the same browser that crashed: the new page does not wait, or fills the room after 12 s', async () => {
    const browser = fakeBrowser();
    const { bus, member } = await roomWith('Content', 50, browser);
    // The first tab crashed before the new page asked: no answer on the BroadcastChannel, no wait.
    member.online = false;
    browser.crash(50);
    const early = bus.client(1, { clientId: 10, browser });
    const readyEarly = result(early);
    bus.join(early);
    await bus.run(1600);
    assert.deepEqual(readyEarly.value, { seed: true });
    bus.destroy();

    // The first tab said that it is ready, and then it crashed: no hello answer, no `bye`.
    const second = await roomWith('Content', 50, browser);
    const late = second.bus.client(1, { clientId: 10, browser });
    const readyLate = result(late);
    second.bus.drop = (message, from) => from === second.member;
    second.bus.join(late);
    await second.bus.run(100);
    browser.crash(50);
    await second.bus.run(11500);
    assert.equal(readyLate.value, null, 'the page waits for the tab that said it is ready');
    await second.bus.run(2000);
    assert.deepEqual(readyLate.value, { seed: true }, 'the wait ends after 12 s');
    second.bus.destroy();
});

test('no BroadcastChannel: a message of a ready client of the same user makes the new page wait', async () => {
    const { bus, member } = await roomWith('Content');
    const tab = bus.client(1, { clientId: 10 });
    const ready = result(tab);
    // The answer of the first tab is late, but its awareness state arrives.
    bus.drop = (message, from) => from === member && message.t !== 'aw';
    bus.join(tab);
    member.transport.whisper({ t: 'aw' });
    await bus.run(4000);
    assert.equal(bus.sent('aw', member).at(-1).r, 1);
    assert.equal(ready.value, null, 'a ready client is in the room: no seed after 1.5 s');
    bus.drop = null;
    await bus.run(4000);
    assert.deepEqual(ready.value, { seed: false });
    assert.equal(tab.text(), 'Content');
    bus.destroy();
});

test('no BroadcastChannel: a late message of a page that left holds the new page for 12 s at most', async () => {
    const { bus, member } = await roomWith('Content');
    const tab = bus.client(1, { clientId: 10 });
    const ready = result(tab);
    bus.join(tab);
    member.transport.whisper({ t: 'aw' });
    // The first tab is gone after that message. It is a tab of the same user: no `leaving` comes.
    bus.drop = (message, from) => from === member && message.t !== 'aw';
    await bus.run(11500);
    assert.equal(ready.value, null);
    await bus.run(2000);
    assert.deepEqual(ready.value, { seed: true });
    bus.destroy();
});

test('a page closes its BroadcastChannel and removes its listeners when it leaves', async () => {
    const browser = fakeBrowser();
    const bus = createBus();
    const listeners = new Set();
    const spy = (target) => {
        const { addEventListener: add, removeEventListener: remove } = target;
        target.addEventListener = (type, fn) => (listeners.add(`${type}`), add.call(target, type, fn));
        target.removeEventListener = (type, fn) => (listeners.delete(`${type}`), remove.call(target, type, fn));
        return () => Object.assign(target, { addEventListener: add, removeEventListener: remove });
    };
    const restore = [spy(window), spy(document)];
    const first = bus.client(1, { clientId: 50, browser });
    const gone = bus.client(1, { clientId: 60, browser });
    const hidden = bus.client(1, { clientId: 70, browser });
    assert.equal(browser.open.size, 3);
    assert.deepEqual([...listeners].sort(), ['freeze', 'pagehide', 'resume']);
    bus.join(first, gone, hidden);
    await bus.run(2000);

    gone.transport.destroy();
    assert.equal(browser.open.size, 2, 'destroy() closes the channel');
    restore.forEach((fn) => fn());
    window.dispatchEvent(new Event('pagehide'));
    assert.equal(browser.open.size, 0, 'pagehide closes the channel of each page');

    // A page that left answers no question: the new page knows of no ready tab.
    const tab = bus.client(1, { clientId: 10, browser });
    const ready = result(tab);
    bus.drop = () => true;
    bus.join(tab);
    await bus.run(1600);
    assert.deepEqual(ready.value, { seed: true });
    bus.destroy();
    assert.equal(browser.open.size, 0);
});

test('two new tabs of one browser at the same moment: one fills the room, the other one takes its state', async () => {
    const browser = fakeBrowser();
    const bus = createBus();
    const clients = [20, 10].map((clientId) => bus.client(1, { clientId, browser }));
    const results = clients.map(result);
    bus.join(...clients);
    await bus.run(1600);
    assert.deepEqual(results[1].value, { seed: true }, 'the lower client ID fills the room after 1.5 s');
    await bus.run(3000);
    assert.deepEqual(results.map((r) => r.value), [{ seed: false }, { seed: true }], 'the tabs do not wait for each other');
    bus.destroy();
});

test('a watcher and a page that works alone do not say that they can give the state', async () => {
    const browser = fakeBrowser();
    const bus = createBus();
    const watcher = bus.client(1, { clientId: 50, browser, member: { role: 'watch' } });
    bus.join(watcher);
    await bus.run(2000);
    assert.deepEqual(await watcher.transport.ready, { seed: true });
    const alone = bus.client(1, { clientId: 60, browser, member: { role: 'watch' } });
    bus.join(alone);
    alone.handlers.error({ status: 403 });
    await bus.run(100);
    const tab = bus.client(1, { clientId: 10, browser, member: { role: 'watch' } });
    const ready = result(tab);
    bus.drop = () => true;
    bus.join(tab);
    await bus.run(1600);
    assert.deepEqual(ready.value, { seed: true }, 'no wait for a tab that answers no hello');
    bus.destroy();
});
