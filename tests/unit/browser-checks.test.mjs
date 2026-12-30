// Unit test of the browser checks of the "Test connection" button (resources/js/browser-checks.js),
// with a fake Laravel Echo (two connections that share client events) and a fake relay.
import assert from 'node:assert/strict';
import { test } from 'node:test';

/** The fake WebSocket service: `connects`, `joins` and `relaysClientEvents` set what it does. */
const fresh = () => ({ connects: true, joins: true, relaysClientEvents: true, listeners: new Set(), clients: [] });
const service = fresh();

class FakeEcho {
    constructor(options) {
        // As pusher-js does.
        if (!options.key) throw new Error('You must pass your app key when you instantiate Pusher.');
        this.options = options;
        this.left = [];
        this.disconnected = false;
        const bindings = new Set();
        this.bindings = bindings;
        this.connector = {
            pusher: {
                connection: {
                    state: 'initialized',
                    bind: (_, fn) => bindings.add(fn),
                    unbind: (_, fn) => bindings.delete(fn),
                },
            },
        };
        service.clients.push(this);
        setTimeout(() => {
            if (!service.connects) return;
            this.connector.pusher.connection.state = 'connected';
            for (const fn of bindings) fn({ current: 'connected' });
        }, 1);
    }
    join(room) {
        this.room = room;
        const channel = {
            here: (fn) => {
                if (service.joins) setTimeout(fn, 1);
                return channel;
            },
            error: (fn) => {
                if (!service.joins) setTimeout(() => fn({ status: 403 }), 1);
                return channel;
            },
            listenForWhisper: (event, fn) => {
                service.listeners.add({ event, fn, channel });
                return channel;
            },
            whisper: (event, data) => {
                if (!service.relaysClientEvents) return;
                for (const listener of service.listeners) if (listener.channel !== channel && listener.event === event) setTimeout(() => listener.fn(data), 1);
            },
        };
        return channel;
    }
    leave(room) {
        this.left.push(room);
    }
    disconnect() {
        this.disconnected = true;
    }
}

let config = {};
let relayMessages = [];

globalThis.window = { CraftMultiplayerEcho: { Echo: FakeEcho, Pusher: class {} } };
// The page state, where t() reads the translations (i18n.js).
globalThis.history = { state: null };
const { craft, fakeFetch } = await import('./fake-bus.mjs');
const requests = fakeFetch(({ action, body }) => {
    if (action === 'config') return { json: config };
    if (action === 'join') return { json: { conn: `c${requests.length}`, cursor: 0, members: [] } };
    if (action === 'sync') {
        relayMessages.push(...body.messages);
        return { json: { messages: body.messages.length ? [] : relayMessages, cursor: 1, members: [] } };
    }
    return { json: { ok: true } };
});

const { browserChecks, socketAddress } = await import('../../resources/js/browser-checks.js');

const reverb = { broadcaster: 'reverb', key: 'rk', wsHost: 'reverb.test', wsPort: 8080, wssPort: 8080, forceTLS: true };

/** Runs the checks with a new config and a new fake service. */
async function run(next, options = {}) {
    Object.assign(service, fresh(), options);
    config = next;
    relayMessages = [];
    requests.length = 0;
    return browserChecks(craft, 'multiplayer.diagnostics.1', { timeout: 50 });
}

const statuses = (results) => Object.fromEntries(results.map((r) => [r.name, r.status]));

test('names the address of the WebSocket', () => {
    assert.equal(socketAddress(reverb), 'wss://reverb.test:8080');
    assert.equal(socketAddress({ ...reverb, forceTLS: false, wsPort: 6001 }), 'ws://reverb.test:6001');
    assert.equal(socketAddress({ broadcaster: 'pusher', cluster: 'eu' }), 'Pusher (cluster eu)');
});

test('passes on a WebSocket that connects and relays client events, and closes both connections', async () => {
    const results = await run({ enabled: true, mode: 'echo', echo: reverb });

    assert.deepEqual(statuses(results), { websocket: 'pass', clientEvents: 'pass', httpRelay: 'skip' });
    assert.equal(service.clients.length, 2);
    for (const client of service.clients) {
        assert.equal(client.room, 'multiplayer.diagnostics.1');
        // The close takes the connection out of the room: a leave message first can come too late.
        assert.deepEqual(client.left, []);
        assert.equal(client.disconnected, true);
        assert.equal(client.options.authEndpoint, 'https://cms.test/admin/actions/multiplayer/auth');
        assert.equal(client.bindings.size, 0, 'no state listener stays');
    }
});

test('fails with the host and port when the browser cannot connect', async () => {
    const [socket, events] = await run({ enabled: true, mode: 'echo', echo: { ...reverb, wsPort: 9999, wssPort: 9999 } }, { connects: false });

    assert.equal(socket.status, 'fail');
    assert.match(socket.message, /wss:\/\/reverb\.test:9999/);
    assert.match(socket.fix, /clientPort/);
    assert.equal(events.status, 'skip');
});

test('fails the WebSocket check when the client does not start, and keeps the other checks', async () => {
    const [socket, events, relay] = await run({ enabled: true, mode: 'echo', echo: { ...reverb, key: '' }, fallback: { http: {} } });

    assert.equal(socket.status, 'fail');
    assert.match(socket.message, /stopped with an error: You must pass your app key/);
    assert.equal(events.status, 'skip');
    assert.equal(relay.status, 'pass');
});

test('fails with the auth status when the join is refused', async () => {
    const [socket] = await run({ enabled: true, mode: 'echo', echo: reverb }, { joins: false });

    assert.equal(socket.status, 'fail');
    assert.match(socket.message, /HTTP 403/);
});

test('fails the client events with the fix of each service', async (t) => {
    const cases = [
        ['Reverb', reverb, /accept_client_events_from/],
        ['Soketi', { ...reverb, broadcaster: 'pusher', wsHost: 'soketi.test' }, /SOKETI_DEFAULT_APP_ENABLE_CLIENT_MESSAGES=true/],
        ['Pusher', { broadcaster: 'pusher', key: 'k', cluster: 'eu', forceTLS: true }, /Enable client events/],
    ];
    for (const [name, echo, fix] of cases) {
        await t.test(name, async () => {
            const [socket, events] = await run({ enabled: true, mode: 'echo', echo }, { relaysClientEvents: false });
            assert.equal(socket.status, 'pass');
            assert.equal(events.status, 'fail');
            assert.match(events.fix, fix);
        });
    }
});

test('sends a message through the relay requests with the http transport, and leaves both connections', async () => {
    const results = await run({ enabled: true, mode: 'http', http: {} });

    assert.deepEqual(statuses(results), { websocket: 'skip', clientEvents: 'skip', httpRelay: 'pass' });
    const relay = requests.filter((r) => r.url.includes('/relay/'));
    assert.deepEqual(relay.map((r) => r.action), ['join', 'join', 'sync', 'sync', 'leave', 'leave']);
    assert.ok(relay.every((r) => r.body.room === 'multiplayer.diagnostics.1'));
});

test('checks the WebSocket and the relay with the auto transport', async () => {
    const results = await run({ enabled: true, mode: 'echo', echo: reverb, fallback: { http: {} } });

    assert.deepEqual(statuses(results), { websocket: 'pass', clientEvents: 'pass', httpRelay: 'pass' });
});

test('skips all checks when co-editing is off', async () => {
    const results = await run({ enabled: false, reason: 'off' });

    assert.deepEqual(statuses(results), { websocket: 'skip', clientEvents: 'skip', httpRelay: 'skip' });
});

test('gives the messages and the fixes in the language of the page', async () => {
    // A new page state: t() keeps the translations of the first page that has some.
    history.state = {
        page: {
            props: {
                craft: {
                    general: {
                        translations: {
                            multiplayer: {
                                'Not used: the transport does not use a WebSocket.': 'Nicht verwendet.',
                                'A test message got through the relay requests in {ms} ms.': 'Eine Testnachricht kam in {ms} ms durch.',
                            },
                        },
                    },
                },
            },
        },
    };
    const results = await run({ enabled: true, mode: 'http', http: {} });

    assert.equal(results[0].message, 'Nicht verwendet.');
    assert.match(results[2].message, /^Eine Testnachricht kam in \d+ ms durch\.$/);
});
