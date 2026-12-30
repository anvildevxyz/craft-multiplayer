// Fakes for the unit tests of the transport, the channels and awareness. No browser, no server.
//
//   useFakeTime()      node:test mock timers for setTimeout, setInterval and Date
//   advance(ms)        moves the fake time in small steps, and lets promises settle after each step
//   createBus()        a fake room: transports (connect()) on one bus, as on a presence channel
//   fakeBrowser()      a fake BroadcastChannel class: the clients that get the same one are tabs of one browser
//   fakeFetch(answer)  a fake fetch for the plugin's actions; it records each request
//   recorder()         channel handlers that record each call
//   later()            a promise that the test resolves later (an answer on its way)
//
// The file name does not end in .test.mjs: it is a helper, not a test.

import { mock } from 'node:test';
import * as Y from 'yjs';
import { connect } from '../../resources/js/transport.js';

// The transport and awareness send events to `document` and `window`, and build action URLs from the
// page's location. requestAnimationFrame uses the fake time.
globalThis.document ??= new EventTarget();
globalThis.window ??= new EventTarget();
globalThis.location ??= { href: 'https://cms.test/admin/content' };
globalThis.requestAnimationFrame ??= (fn) => setTimeout(fn, 16);
// Node has a real BroadcastChannel: it would join the transports of a test file, and keep the process
// open. A test gives its clients a fake one (fakeBrowser()).
globalThis.BroadcastChannel = undefined;

export const craft = { actionUrl: 'https://cms.test/admin/actions', csrfTokenValue: 'token' };
export const ROOM = 'multiplayer.entry.5.1';

/**
 * Turns on the fake time. It starts at a large value: the transport compares times with 0 ("never").
 */
export function useFakeTime(now = 1_000_000_000) {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now });
}

/** Lets all promises and callbacks that wait settle (setImmediate is not faked). */
export const settle = () => new Promise((resolve) => setImmediate(resolve));

/** Moves the fake time by `ms` in steps of `step` ms. `between` runs before each step. */
export async function advance(ms, step = 10, between = () => {}) {
    for (let done = 0; done < ms; done += step) {
        await settle();
        between();
        await settle();
        mock.timers.tick(Math.min(step, ms - done));
    }
    await settle();
    between();
    await settle();
}

/**
 * A fake room. Each client is a transport (connect()) on a fake channel. A message that a client sends
 * goes to the queue, and deliver() gives it to the other clients in the room, with the sender's user
 * ID, as Reverb or Pusher do.
 *
 *   client(userId, { clientId, member, slow, browser })  a new client (not in the room yet). clientId:
 *                                 its Yjs client ID; member: more member data from the server
 *                                 (`protected`); slow: what its channel says of slow pages at the join
 *                                 (channels.js); browser: its BroadcastChannel class (fakeBrowser()).
 *   join(...clients)              the clients join together: `joining` for the others, `here` for them
 *   leave(client)                 the client leaves: `leaving` for the others
 *   reconnect(client)             the client is online again, and gets `here` again
 *   drop                          (message, from, to) => true drops the message for `to`
 *   log                           every message that went on the bus: { from, message }
 *   run(ms)                       moves the fake time and delivers the messages
 *
 * A client has { userId, doc, transport, handlers, online, leaves, rejoins }. While `online` is false,
 * its messages are lost, and it gets none. `leaves` and `rejoins` record the calls of its channel.
 */
export function createBus({ chunk = 6000 } = {}) {
    const clients = [];
    const queue = [];
    const log = [];
    const memberOf = (client) => ({ id: client.userId, name: `User ${client.userId}`, ...client.member });
    const inRoom = () => clients.filter((client) => client.inRoom);

    const bus = {
        clients,
        log,
        drop: null,

        client(userId, { clientId, member = {}, slow = null, browser } = {}) {
            const doc = new Y.Doc();
            if (clientId !== undefined) doc.clientID = clientId;
            const client = { userId, doc, member, slow, online: true, inRoom: false, handlers: null, leaves: [], rejoins: 0 };
            const channel = {
                chunk,
                send(message) {
                    if (!client.online) return;
                    const copy = structuredClone(message);
                    log.push({ from: client, message: copy });
                    queue.push({ from: client, message: copy });
                },
                idle: () => true,
                onDrain: () => () => {},
                rejoin() {
                    client.rejoins++;
                },
                leave(options) {
                    client.leaves.push(options);
                    if (client.inRoom) bus.leave(client);
                },
            };
            client.channel = channel;
            const open = (craftArg, room, handlers) => {
                client.handlers = handlers;
                return Promise.resolve({ channel, mode: 'echo' });
            };
            client.transport = connect({ doc, context: { room: ROOM, userId } }, craft, open, browser);
            client.text = (name = 't') => doc.getText(name).toString();
            clients.push(client);
            return client;
        },

        join(...list) {
            const before = inRoom();
            for (const client of list) client.inRoom = true;
            const members = inRoom().map(memberOf);
            for (const other of before) for (const client of list) other.handlers.joining(memberOf(client));
            for (const client of list) client.handlers.here(members, false, client.slow);
        },

        leave(client) {
            client.inRoom = false;
            for (const other of inRoom()) other.handlers.leaving(memberOf(client));
        },

        reconnect(client) {
            client.online = true;
            client.handlers.here(inRoom().map(memberOf));
        },

        /** Gives each queued message to the other clients in the room (also the ones sent meanwhile). */
        deliver() {
            for (let count = 0; queue.length; count++) {
                if (count > 100_000) throw new Error('The bus does not settle.');
                const { from, message } = queue.shift();
                for (const to of clients) {
                    if (to === from || !to.inRoom || !to.online) continue;
                    if (bus.drop?.(message, from, to)) continue;
                    to.handlers.message(structuredClone(message), String(from.userId));
                }
            }
        },

        run(ms, step = 10) {
            return advance(ms, step, () => bus.deliver());
        },

        /** The messages on the bus of a type, optionally only from one client. */
        sent(type, from = null) {
            return log.filter((entry) => entry.message.t === type && (from === null || entry.from === from)).map((entry) => entry.message);
        },

        destroy() {
            for (const client of clients) client.transport.destroy();
        },
    };
    return bus;
}

/**
 * A fake browser: a BroadcastChannel class. A message goes to the other open channels of the same name
 * in this browser, after the code that runs now. `Channel.open` has the open channels; `Channel.crash(c)`
 * closes the channels of the page with the Yjs client ID `c` without a word (it reads the ID from the
 * first message of each channel).
 */
export function fakeBrowser() {
    return class Channel {
        static open = new Set();
        static crash(c) {
            for (const channel of Channel.open) if (channel.c === c) Channel.open.delete(channel);
        }
        constructor(name) {
            this.name = name;
            this.onmessage = null;
            Channel.open.add(this);
        }
        postMessage(data) {
            if (!Channel.open.has(this)) return;
            this.c ??= data?.c;
            const copy = structuredClone(data);
            queueMicrotask(() => {
                for (const other of Channel.open) if (other !== this && other.name === this.name) other.onmessage?.({ data: structuredClone(copy) });
            });
        }
        close() {
            Channel.open.delete(this);
        }
    };
}

/**
 * Replaces fetch. `answer(request)` returns { status, json }, an Error (a network error), or a promise
 * of one of those. Each request is { url, action, body, keepalive, at }: `action` is the last part of
 * the URL ('join', 'sync', 'config' …), and `at` the fake time.
 */
export function fakeFetch(answer) {
    const requests = [];
    globalThis.fetch = async (url, options = {}) => {
        const request = {
            url: String(url),
            action: String(url).split('?')[0].split('/').pop(),
            body: options.body ? JSON.parse(options.body) : null,
            keepalive: options.keepalive === true,
            at: Date.now(),
        };
        requests.push(request);
        const result = await answer(request);
        if (result instanceof Error) throw result;
        const { status = 200, json = {} } = result ?? {};
        return { status, ok: status >= 200 && status < 300, json: async () => structuredClone(json) };
    };
    return requests;
}

/** Handlers that record each call: calls.state → [['connecting'], ['connected'], …]. */
export function recorder() {
    const calls = {};
    const handlers = {};
    for (const name of ['here', 'joining', 'leaving', 'message', 'server', 'revoked', 'state', 'error']) {
        calls[name] = [];
        handlers[name] = (...args) => calls[name].push(args);
    }
    return { handlers, calls };
}

/** A promise that the test resolves later: an answer that is still on its way. */
export function later() {
    let resolve;
    const promise = new Promise((r) => (resolve = r));
    return { promise, resolve };
}
