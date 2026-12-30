// Unit test for the WebSocket client as a script of its own: channels.js loads cp-echo.js only for
// the `echo` transport, next to the main script and with its version query, and only once. The page's
// WebSocket closes some seconds after its last room left.
// Run: node tests/unit/echo-load.test.mjs

import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

// The page: the main script's own <script> element, and a <head> that records the scripts it gets.
const scripts = [];
let loads = true;
globalThis.window = new EventTarget();
globalThis.document = Object.assign(new EventTarget(), {
    currentScript: { src: 'https://cms.test/cpresources/abc/cp-main.js?v=7' },
    createElement: () => ({}),
    head: {
        append(script) {
            scripts.push(script);
            setTimeout(() => {
                if (!loads) return script.onerror();
                window.CraftMultiplayerEcho = { Echo: FakeEcho, Pusher: FakePusher };
                script.onload();
            }, 5);
        },
    },
});

// Echo: any property and any call give the same stub, so echoChannel() can run on it. It counts the
// calls of disconnect().
let disconnects = 0;
const disconnect = () => disconnects++;
const stub = new Proxy(function () {}, { get: (_, key) => (key === 'then' ? undefined : key === 'disconnect' ? disconnect : stub), apply: () => stub });
const echoes = [];
class FakePusher {}
class FakeEcho {
    constructor(options) {
        echoes.push(options);
        return stub;
    }
}

const { craft, fakeFetch } = await import('./fake-bus.mjs');
const { openChannel } = await import('../../resources/js/channels.js');

fakeFetch(({ action }) => (action === 'config' ? { json: { enabled: true, mode: 'echo', echo: { broadcaster: 'reverb', key: 'k' } } } : { json: { revoked: [] } }));
const handlers = { here() {}, joining() {}, leaving() {}, message() {}, server() {}, revoked() {}, state() {}, error() {} };

test('the echo transport loads cp-echo.js next to the main script; a page goes on alone when it fails', async () => {
    loads = false;
    const result = await openChannel(craft, 'multiplayer.entry.5.1', handlers);
    assert.equal(scripts.length, 1, 'one script');
    assert.equal(scripts[0].src, 'https://cms.test/cpresources/abc/cp-echo.js?v=7', 'next to the main script, with its version query');
    assert.deepEqual(result, { disabled: 'error' }, 'no WebSocket client and no fallback: the page edits alone');
});

test('a later room tries again; once loaded, the client is not loaded again', async () => {
    loads = true;
    const first = await openChannel(craft, 'multiplayer.entry.5.1', handlers);
    assert.equal(first.mode, 'echo');
    assert.equal(scripts.length, 2, 'the failed load is tried again');
    assert.equal(echoes.length, 1, 'Echo starts with the loaded client');
    assert.equal(echoes[0].Pusher, FakePusher);
    first.channel.leave({ flush: false });
    const second = await openChannel(craft, 'multiplayer.entry.6.1', handlers);
    assert.equal(second.mode, 'echo');
    assert.equal(scripts.length, 2, 'no second load');
    second.channel.leave({ flush: false });
});

test('the WebSocket closes 10 s after the last room left; a room that opens before that keeps it', async () => {
    const first = await openChannel(craft, 'multiplayer.entry.5.1', handlers);
    const before = echoes.length;
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    first.channel.leave({ flush: false });
    mock.timers.tick(9000);
    assert.equal(disconnects, 0, 'the connection stays for an Inertia visit to the next edit page');

    const second = await openChannel(craft, 'multiplayer.entry.6.1', handlers);
    assert.equal(echoes.length, before, 'the next room uses the same connection');
    mock.timers.tick(20000);
    assert.equal(disconnects, 0, 'a page in a room keeps its connection');

    second.channel.leave({ flush: false });
    mock.timers.tick(10000);
    assert.equal(disconnects, 1, 'no room for 10 s: the connection closes');

    const third = await openChannel(craft, 'multiplayer.entry.5.1', handlers);
    assert.equal(echoes.length, before + 1, 'a later room connects again');
    third.channel.leave({ flush: false });
    mock.timers.tick(10000);
    assert.equal(disconnects, 2);
    mock.timers.reset();
});
