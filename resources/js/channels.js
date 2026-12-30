// Channels: the network under the transport. The server's config picks one:
//
//   echo  A Laravel presence channel over WebSocket (Reverb or Pusher). Messages are client events
//         (whispers). An outbox holds the client event rate limit of the service.
//   http  The plugin's HTTP relay: the browser polls Craft. It needs nothing but the PHP host.
//
// Both give the transport the same interface:
//
//   handlers: here(members, stayed?, slow?)  the members, on each (re)join: the transport says hello
//                                        again, so a client that was away catches up. stayed: true
//                                        when the page did not leave (the list has more members).
//                                        slow: { clients, wait } when pages are in the room whose
//                                        answer to a hello can take `wait` ms (slowPages()), else null
//             kept(message)              optional: a message that waits over a rejoin, before `here`
//             joining(member), leaving(member)
//             message(message, sender)   a member's message; sender: the user ID from the server
//             server(message)            a message from the server (`saved`, `applied`, `revoked` …)
//             revoked(ids)               the users whose access the server revoked, before the join
//             state(s)                   'connecting', 'connected' or 'offline'
//             error(e)                   the room refused the page, or the channel failed (the relay
//                                        gives { status })
//   channel:  send(message, key?)  key: a queued message with the same key is replaced
//             idle()               true when a message can go out now
//             onDrain(fn)          fn runs when the queue is empty again
//             chunk                the largest data string in one message
//             leave({ flush })     flush (default true): send the messages that still wait, then leave.
//                                  false drops them (a revoked user must not send more edits).
//             rejoin()             optional: ask for the channel again after an error that is no refusal
//             mode                 'echo' or 'http' (optional; openChannel() also returns it)
//             fallback             true when the page fell back to the relay (`auto` transport)
//             relayMembers         true when a WebSocket page knows of members on the relay (`auto`
//                                  transport): their messages take the time of the relay
//             membersUnknown       true when the channel does not know all members yet (a page that
//                                  fell back): the transport does not seed before an answer

import { createOutbox } from './outbox.js';
import { loadSibling } from './page.js';

const EVENT = 'y';

let configPromise = null;
let echoInstance = null;

// The WebSocket client (laravel-echo and pusher-js) is a script of its own: resources/js/echo.js, published
// as cp-echo.js next to this script. loadEcho() loads it.
const ECHO_SCRIPT = 'cp-echo.js';
const scriptUrl = globalThis.document?.currentScript?.src ?? '';
let Echo = null;
let Pusher = null;
let echoLoading = null;

/**
 * Loads the WebSocket client once. Resolves to true when Echo and Pusher are there (window.CraftMultiplayerEcho).
 * Exported for the browser checks (browser-checks.js).
 */
export function loadEcho() {
    const load = () => (window.CraftMultiplayerEcho || !scriptUrl ? Promise.resolve() : loadSibling(scriptUrl, ECHO_SCRIPT).catch(() => {}));
    echoLoading ??= load().then(() => {
        ({ Echo = null, Pusher = null } = window.CraftMultiplayerEcho ?? {});
        // A failed load is not kept: the next room tries again.
        if (!Echo) echoLoading = null;
        return Boolean(Echo);
    });
    return echoLoading;
}

/**
 * The URL of a controller action: `path` goes after Craft's action URL, before its query string. On a
 * site that is not the primary site, the action URL has one (`…/admin/actions?site=de`).
 */
export function actionUrl(craft, path) {
    const url = new URL(craft.actionUrl, location.href);
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
    return url.href;
}

/** The headers that Craft needs for an action request: the CSRF token, and a JSON answer. */
const csrfHeaders = (craft) => ({ Accept: 'application/json', 'X-CSRF-TOKEN': craft.csrfTokenValue });

/** The JSON body of an answer, or null when it has none. */
export const readJson = (response) => Promise.resolve().then(() => response.json()).catch(() => null);

/**
 * A JSON POST request to a plugin action: `body` goes as JSON, with Craft's session and CSRF token.
 * `init` adds fetch options, for example { keepalive: true }.
 */
export function postJson(craft, path, body, init = {}) {
    return fetch(actionUrl(craft, path), {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', ...csrfHeaders(craft) },
        body: JSON.stringify(body),
        ...init,
    });
}

// A failed config request (an HTTP error, a network error) is not kept: a call after `configRetryAt`
// loads again. The wait doubles with each failure in a row, from 5 s to at most 60 s.
const CONFIG_RETRY = 5000;
const CONFIG_RETRY_MAX = 60000;
let configFailures = 0;
let configRetryAt = 0;

/**
 * The server's config. A failed load gives { enabled: false, reason, failed: true, retryAt }: the
 * caller can try again after `retryAt`. A config with `enabled: false` from the server is kept.
 * fresh: load it again (the browser checks: the admin can save other settings between two runs).
 */
export function loadConfig(craft, { fresh = false } = {}) {
    if (configPromise && !fresh && !(configRetryAt && Date.now() >= configRetryAt)) return configPromise;
    configRetryAt = 0;
    configPromise = fetch(actionUrl(craft, 'multiplayer/config'), {
        headers: { Accept: 'application/json' },
        credentials: 'same-origin',
    })
        .then(async (response) => {
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const config = await response.json();
            configFailures = 0;
            return config;
        })
        .catch((error) => {
            configFailures++;
            configRetryAt = Date.now() + Math.min(CONFIG_RETRY_MAX, CONFIG_RETRY * 2 ** (configFailures - 1));
            return { enabled: false, reason: error?.message ?? String(error), failed: true, retryAt: configRetryAt };
        });
    return configPromise;
}

/** Opens the channel of a room. Returns { channel, mode }, or { disabled: reason, denied? }. */
export async function openChannel(craft, room, handlers) {
    const config = await loadConfig(craft);
    if (!config.enabled) return { disabled: config.reason ?? 'off', denied: config.denied === true };
    // A revoked page can stay on the channel: drop its messages from the start.
    const keep = await loadKeep(craft, room);
    // The room has the most editors that the setting `maxEditors` allows: no join, edit alone.
    if (keep.full) return { disabled: 'full' };
    handlers.revoked(keep.revoked);
    // The WebSocket client loads only when the page uses it. When it does not load, the `auto` transport
    // uses the relay, as for a WebSocket that does not connect.
    if (config.mode === 'echo' && !(config.fallback && relayFallback) && !(await loadEcho())) {
        if (!config.fallback) return { disabled: 'error' };
        console.info('[multiplayer] The WebSocket client does not load. This page uses the HTTP relay.');
        relayFallback = true;
    }
    if (config.mode === 'echo' && config.fallback) {
        // An earlier room of this page fell back already: the WebSocket will not connect now either.
        if (relayFallback) return { channel: fallbackRelay(config, craft, room, handlers), mode: 'http' };
        return { channel: fallbackChannel(config, craft, room, handlers), mode: 'echo' };
    }
    return { channel: config.mode === 'http' ? httpChannel(config.http ?? {}, craft, room, handlers) : echoChannel(config, craft, room, handlers), mode: config.mode };
}

/**
 * The join check before the join (rooms/keep). `revoked`: the users whose access to the room the server
 * revoked (RevokedUsers on the server). Reverb and Pusher cannot remove them from the presence channel,
 * and the members who were there when it happened are not the only ones who must ignore them. `full`:
 * the room refuses this user because it is full. On an error the list is empty: the page joins.
 * An answer 403 that is not `full` also joins: the join itself gets the refusal, and the page says why.
 */
async function loadKeep(craft, room) {
    try {
        const response = await postJson(craft, 'multiplayer/rooms/keep', { room });
        if (response.status !== 403 && !response.ok) return { revoked: [] };
        // A 403 (the server refuses this user) has the list too.
        const answer = await readJson(response);
        const revoked = Array.isArray(answer?.revoked) ? answer.revoked.map(String) : [];
        return { revoked, full: response.status === 403 && answer?.full === true };
    } catch {
        return { revoked: [] };
    }
}

// The fallback of the `auto` transport.
//
// A page whose WebSocket does not connect (a proxy blocks it, the WebSocket server is down) uses the HTTP
// relay instead, once, for the rest of the page. The others stay on the WebSocket, and the server bridges
// the two kinds of member: it forwards a relay member's messages to the WebSocket room (event
// `multiplayer.relay`), and each WebSocket page copies its own messages into the relay while relay
// members are there (a mirror connection, see echoChannel).

// The WebSocket must connect in this time, or the page falls back.
const FALLBACK_AFTER = 8000;
// Pusher protocol states that mean that the WebSocket does not connect.
const FAILED_STATES = new Set(['unavailable', 'failed']);
// The page fell back: later rooms of the page use the relay at once.
let relayFallback = false;

/**
 * A relay channel for a page that fell back. Its parts are as small as on the WebSocket: the server
 * forwards each message in one WebSocket event. It does not know the members on the WebSocket until
 * their mirrors join, so the transport waits for an answer before it fills the room (membersUnknown).
 */
function fallbackRelay(config, craft, room, handlers) {
    return Object.assign(httpChannel(config.fallback.http ?? {}, craft, room, handlers, { chunk: 6000 }), {
        mode: 'http',
        fallback: true,
        membersUnknown: true,
    });
}

/** The WebSocket channel, until it fails to connect: then the relay channel. */
function fallbackChannel(config, craft, room, handlers) {
    const drains = new Set();
    let offs = [];
    let connected = false;
    let closed = false;
    let timer = null;
    let current = null;

    function switchToRelay() {
        if (connected || closed || current?.fallback) return;
        clearTimeout(timer);
        console.info('[multiplayer] The WebSocket does not connect. This page uses the HTTP relay, and the server bridges it to the others.');
        current.leave({ flush: false });
        echoInstance?.disconnect();
        echoInstance = null;
        relayFallback = true;
        current = fallbackRelay(config, craft, room, handlers);
        for (const off of offs) off?.();
        offs = [...drains].map((fn) => current.onDrain(fn));
    }

    timer = setTimeout(switchToRelay, FALLBACK_AFTER);
    current = echoChannel(config, craft, room, {
        ...handlers,
        state(state, raw) {
            if (state === 'connected') {
                connected = true;
                clearTimeout(timer);
            } else if (!connected && FAILED_STATES.has(raw)) {
                queueMicrotask(switchToRelay);
            }
            handlers.state(state);
        },
    });
    // After an Inertia visit, the page's WebSocket is connected already, and Pusher reports no change.
    if (echoInstance?.connector.pusher.connection.state === 'connected') {
        connected = true;
        clearTimeout(timer);
    }

    return {
        get chunk() {
            return current.chunk;
        },
        get mode() {
            return current.fallback ? 'http' : 'echo';
        },
        get fallback() {
            return current.fallback === true;
        },
        get membersUnknown() {
            return current.fallback === true;
        },
        get relayMembers() {
            return current.relayMembers === true;
        },
        get rejoin() {
            return current.rejoin;
        },
        send: (message, key = null) => current.send(message, key),
        idle: () => current.idle(),
        onDrain(fn) {
            drains.add(fn);
            const off = current.onDrain(fn);
            offs.push(off);
            return () => {
                drains.delete(fn);
                off?.();
            };
        },
        leave(options) {
            closed = true;
            clearTimeout(timer);
            current.leave(options);
        },
    };
}

/**
 * A new Laravel Echo client (one WebSocket connection) with the server's options and the plugin's channel
 * auth endpoint. Call loadEcho() first. Exported for the browser checks (browser-checks.js).
 */
export function createEcho(config, craft) {
    return new Echo({
        ...config.echo,
        Pusher,
        enabledTransports: ['ws', 'wss'],
        authEndpoint: actionUrl(craft, 'multiplayer/auth'),
        auth: { headers: csrfHeaders(craft) },
    });
}

// The page's Echo client is one WebSocket connection for all its rooms, one after the other. It closes
// this long after the last room left: an Inertia visit to the next edit page uses it again, and a tab
// that is on no edit page any more does not keep a connection (Pusher and Ably count them).
const ECHO_IDLE = 10000;
let echoRooms = 0;
let echoIdleTimer = null;

/** The page's Echo client, for one more room. */
function holdEcho(config, craft) {
    clearTimeout(echoIdleTimer);
    echoInstance ??= createEcho(config, craft);
    echoRooms++;
    return echoInstance;
}

/** A room left the Echo client `echo`. Not the page's client any more after a fallback: that one is closed. */
function releaseEcho(echo) {
    if (echo !== echoInstance || --echoRooms > 0) return;
    clearTimeout(echoIdleTimer);
    echoIdleTimer = setTimeout(() => {
        if (echo !== echoInstance) return;
        echo.disconnect();
        echoInstance = null;
    }, ECHO_IDLE);
}

function echoChannel(config, craft, room, handlers) {
    const echo = holdEcho(config, craft);
    let presence = null;
    let left = false;
    // What this page sent in the last EXIT_WINDOW ms: it goes again in the exit request (see leave()).
    let recent = [];
    const outbox = createOutbox(
        (message) => {
            const now = Date.now();
            recent = recent.filter((entry) => now - entry.at < EXIT_WINDOW);
            recent.push({ message, at: now });
            presence?.whisper(EVENT, message);
        },
        { rate: config.limits?.rate ?? Infinity },
    );
    const bridge = config.fallback ? relayBridge(config.fallback.http ?? {}, craft, room, handlers) : null;

    presence = echo
        .join(room)
        .here((list) => (bridge ? bridge.here(list) : handlers.here(list)))
        .joining((member) => (bridge ? bridge.joining(member) : handlers.joining(member)))
        .leaving((member) => (bridge ? bridge.leaving(member) : handlers.leaving(member)))
        // Reverb and Pusher add the sender's user ID to a client event on a presence channel.
        .listenForWhisper(EVENT, (message, meta) => handlers.message(message, meta?.user_id))
        // Messages from the server (a save of the entry): members cannot send this event, because
        // client events must start with "client-".
        .listen('.multiplayer.server', handlers.server)
        .error(handlers.error);
    // Messages that the server forwards: from members who fell back to the relay (`auto` transport), and
    // the last messages of a page that left (exit).
    presence.listen('.multiplayer.relay', (payload) => {
        if (bridge && !payload?.from?.exit) bridge.forwarded(payload);
        else for (const message of payload?.messages ?? []) handlers.message(message, payload.from?.id);
    });

    // Pusher's connection state: connected, connecting, unavailable, disconnected, failed.
    const connection = echo.connector.pusher.connection;
    const onState = ({ current }) => handlers.state(current === 'connected' ? 'connected' : current === 'connecting' ? 'connecting' : 'offline', current);
    connection.bind('state_change', onState);

    return {
        // Pusher and Reverb refuse client events over 10 KB, the JSON envelope included.
        chunk: 6000,
        get relayMembers() {
            return bridge?.relayMembers() === true;
        },
        send(message, key = null) {
            outbox.push(message, key);
            bridge?.send(message, key);
        },
        idle: () => outbox.idle(),
        onDrain: (fn) => outbox.onDrain(fn),
        // Asks for the subscription again, after an auth error that is not a refusal. While the WebSocket
        // is not connected, Pusher does that itself when it connects.
        rejoin() {
            if (!left) presence.subscribe();
        },
        leave({ flush = true } = {}) {
            // A second leave would count the room two times (releaseEcho()).
            if (left) return;
            left = true;
            // Messages that wait for the rate limit go out now: the channel closes, and a few messages
            // over the limit are better than lost edits.
            outbox.close({ flush });
            bridge?.leave({ flush });
            connection.unbind('state_change', onState);
            echo.leave(room);
            releaseEcho(echo);
            if (flush) sendExit(craft, room, recent.map((entry) => entry.message));
        },
    };
}

// The last messages of a page that leaves also go in one keepalive request: the browser can drop a
// WebSocket message that is still in the socket's buffer when the page unloads. The server forwards them
// (ExitController); a member that got them on the WebSocket ignores the copy.
const EXIT_WINDOW = 1500;
const EXIT_BYTES = 60_000;

function sendExit(craft, room, messages) {
    // Only edits matter (updates and their parts). A hello or an answer of a page that left would make
    // the others answer a member who is gone.
    const out = [];
    let bytes = 0;
    for (const message of messages.filter((m) => m?.t === 'upd')) {
        const size = JSON.stringify(message).length;
        if (bytes + size > EXIT_BYTES) break;
        out.push(message);
        bytes += size;
    }
    if (!out.length) return;
    postJson(craft, 'multiplayer/rooms/exit', { room, messages: out }, { keepalive: true }).catch(() => {});
}

/**
 * The pages on the relay whose answer a new member must wait for, from `others` of the server's answer
 * (Relay::others(): their number, and the seconds since the newest request of one of them): { clients,
 * wait }, or null for none. The member list has users, so it does not show a second tab of the page's own
 * user. And a hidden tab polls only every 2 × `quiet` ms: its answer needs its next poll, its request
 * with the answer and the new member's next poll (`quiet`), with 4 s for the three requests and for the
 * browser, which runs the timers of a hidden tab up to 1 s late. When the newest request is older than a
 * hidden tab's poll time and 5 s, no page polls any more (a closed laptop): the new member does not wait.
 */
function slowPages(options, others) {
    const quiet = options.quiet ?? 1500;
    if (!(others?.count > 0) || others.age * 1000 > 2 * quiet + 5000) return null;
    return { clients: others.count, wait: 3 * quiet + 4000 };
}

// A relay member that sent nothing for this long leaves the WebSocket page's member list, and the page
// stops its mirror when no relay member is left. A relay page sends an awareness heartbeat every 15 s.
const RELAY_IDLE = 60000;
// A mirror that the relay refused starts again after this time at the earliest.
const MIRROR_RETRY = 10000;

/**
 * The WebSocket page's half of the bridge (`auto` transport): it knows the members who fell back to the
 * relay, and while there are some, it copies its own messages into the relay (a mirror connection, which
 * the server does not forward again). It adds the relay members to the page's member list, so that the
 * transport counts them (a new member waits for their state) and the presence bar shows them.
 * Exported for the unit tests.
 */
export function relayBridge(options, craft, room, handlers) {
    const onSocket = new Map();
    const onRelay = new Map();
    // When each relay member last sent something.
    const relaySeen = new Map();
    let mirror = null;
    let mirrorFailedAt = -Infinity;
    let peeked = false;
    let closed = false;
    // The slow pages that the peek named (slowPages()).
    let slow = null;

    const quiet = () => {};
    function startMirror() {
        if (mirror || closed || Date.now() - mirrorFailedAt < MIRROR_RETRY) return;
        // The mirror only sends: the relay members' messages come as forwarded events.
        const channel = httpChannel(options, craft, room, { here: quiet, joining: quiet, leaving: quiet, message: quiet, server: quiet, state: quiet, error: failed }, { mirror: true, chunk: 6000 });
        mirror = channel;
        // The relay refused the mirror, and its channel is closed: the next message of a relay member
        // starts a new one, or the relay members would get no more messages of this page.
        function failed(error) {
            console.warn('[multiplayer] The relay mirror failed', error);
            if (mirror !== channel) return;
            mirror = null;
            mirrorFailedAt = Date.now();
        }
    }
    /** Notes a relay member. `tell`: false when the caller gives the page the whole member list after it. */
    function addRelayMember(member, tell = true) {
        if (!member) return;
        const id = String(member.id);
        relaySeen.set(id, Date.now());
        if (onRelay.has(id)) return;
        onRelay.set(id, member);
        if (tell && !onSocket.has(id)) handlers.joining(member);
    }
    const all = () => [...new Map([...onRelay, ...onSocket]).values()];

    const idleTimer = setInterval(() => {
        const now = Date.now();
        for (const [id, member] of onRelay) {
            if (now - (relaySeen.get(id) ?? 0) < RELAY_IDLE) continue;
            onRelay.delete(id);
            relaySeen.delete(id);
            if (!onSocket.has(id)) handlers.leaving(member);
        }
        if (mirror && !onRelay.size) {
            mirror.leave({ flush: false });
            mirror = null;
        }
    }, 15000);

    return {
        here(list) {
            onSocket.clear();
            for (const member of list) onSocket.set(String(member.id), member);
            handlers.here(all(), false, slow);
            if (peeked) return;
            peeked = true;
            // Members who fell back before this page came: start the mirror, and say hello again with them.
            postJson(craft, 'multiplayer/relay/peek', { room })
                .then((response) => (response.ok ? response.json() : { users: [] }))
                .then(({ users, others }) => {
                    if (closed || !users?.length) return;
                    for (const member of users) addRelayMember(member, false);
                    startMirror();
                    // The page did not leave: the list only has more members. A relay page of this
                    // page's own user is not one of them: `slow` names it.
                    slow = slowPages(options, others);
                    handlers.here(all(), true, slow);
                })
                .catch(() => {});
        },
        joining(member) {
            onSocket.set(String(member.id), member);
            handlers.joining(member);
        },
        leaving(member) {
            onSocket.delete(String(member.id));
            if (!onRelay.has(String(member.id))) handlers.leaving(member);
        },
        forwarded({ from, messages } = {}) {
            if (closed || !Array.isArray(messages)) return;
            addRelayMember(from);
            startMirror();
            for (const message of messages) handlers.message(message, from?.id);
        },
        send(message, key) {
            mirror?.send(message, key);
        },
        /** True while the page knows of a member on the relay. */
        relayMembers: () => onRelay.size > 0,
        leave(options) {
            closed = true;
            clearInterval(idleTimer);
            mirror?.leave(options);
            mirror = null;
        },
    };
}

/**
 * mirror: a WebSocket page's copy of its own messages for the relay members (see relayBridge). The
 * server marks the connection, and does not forward its messages to the WebSocket again.
 * chunk: the largest data string in one message.
 * Exported for the unit tests.
 */
export function httpChannel(options, craft, room, handlers, { mirror = false, chunk = 200000 } = {}) {
    const ACTIVE = options.active ?? 300;
    const QUIET = options.quiet ?? 1500;
    // A room is active for this long after the last message in either direction.
    const ACTIVE_FOR = 5000;
    // The shortest time between two requests, so that a burst of messages goes in one request.
    const MIN_GAP = 60;
    // One request carries at most this many messages and about this many bytes (the server's limit
    // is 500 and 512 KB). The rest waits for the next request.
    const MAX_COUNT = 400;
    const MAX_BYTES = 400_000;
    // Answers that do not get better by sending the same request again.
    const FATAL = new Set([401, 403, 413, 419, 422]);

    const members = new Map();
    const drain = new Set();
    let pending = [];
    // The messages of the sync request in flight. A leave sends them again: the page can unload before
    // that request arrives.
    let sending = [];
    // The messages for the leave, when leave() runs before the join completed.
    let leftover = [];
    let conn = null;
    let cursor = 0;
    let inFlight = false;
    let timer = null;
    let timerAt = 0;
    let closed = false;
    let failures = 0;
    let lastActivity = 0;
    let lastRequest = 0;
    // The slow pages of the newest join (slowPages()).
    let slow = null;

    const post = (action, body, extra = {}) => postJson(craft, `multiplayer/relay/${action}`, { room, ...body }, extra);

    function setMembers(list, initial) {
        const next = new Map(list.map((member) => [member.id, member]));
        if (!initial) {
            for (const [id, member] of next) if (!members.has(id)) safely(handlers.joining, member);
            for (const [id, member] of members) if (!next.has(id)) safely(handlers.leaving, member);
        }
        members.clear();
        for (const [id, member] of next) members.set(id, member);
    }

    /** The first pending messages that fit in one request. */
    function takeBatch() {
        let bytes = 0;
        let count = 0;
        while (count < pending.length && count < MAX_COUNT) {
            const size = JSON.stringify(pending[count].message).length;
            if (count > 0 && bytes + size > MAX_BYTES) break;
            bytes += size;
            count++;
        }
        return pending.splice(0, count);
    }

    /**
     * Calls a handler with one item of an answer. One that fails must not drop the rest of the answer:
     * the cursor has moved on, and the relay does not send these messages again.
     */
    function safely(fn, item) {
        try {
            fn(item);
        } catch (error) {
            console.warn('[multiplayer] A relay message failed', error);
        }
    }

    /** A final refusal. A 403 can say why: the server message `removed`, or `full` (see loadKeep()). */
    async function refused(response) {
        closed = true;
        const error = { status: response.status };
        const body = response.status === 403 ? await readJson(response) : null;
        if (body?.server) error.server = body.server;
        if (body?.full === true) error.full = true;
        handlers.error(error);
    }

    async function join() {
        handlers.state('connecting');
        const response = await post('join', mirror ? { mirror: true } : {});
        // The page left while the join was on its way: leave the new connection at once, and tell nobody.
        if (closed) {
            if (!response.ok) return;
            const data = await response.json();
            conn = data.conn;
            cursor = data.cursor;
            sendLeave(leftover);
            return;
        }
        if (FATAL.has(response.status)) return refused(response);
        if (!response.ok) throw new Error(`join: HTTP ${response.status}`);
        const data = await response.json();
        conn = data.conn;
        cursor = data.cursor;
        slow = slowPages(options, data.others);
        setMembers(data.members, true);
        failures = 0;
        handlers.state('connected');
        again();
    }

    /**
     * Gives the transport the member list of a join. The messages that wait are from before this join:
     * the transport marks them (`kept`), because they go out before the hello of this join.
     */
    function again() {
        for (const entry of pending) handlers.kept?.(entry.message);
        handlers.here([...members.values()], false, slow);
    }

    async function tick() {
        timer = null;
        if (closed || inFlight) return;
        inFlight = true;
        lastRequest = Date.now();
        let out = [];
        try {
            if (!conn) await join();
            if (closed || !conn) return;
            out = takeBatch();
            sending = out;
            const response = await post('sync', { conn, cursor, messages: out.map((entry) => entry.message) });
            sending = [];
            // The page left meanwhile: the leave sent these messages again. Nothing more to do.
            if (closed) return;
            if (FATAL.has(response.status)) return refused(response);
            if (response.status === 410) {
                // The connection timed out (a sleeping laptop). Join again; the hello catches up.
                conn = null;
                pending = out.concat(pending);
                return;
            }
            if (!response.ok) throw new Error(`sync: HTTP ${response.status}`);
            const data = await response.json();
            if (closed) return;
            cursor = data.cursor;
            if (failures) handlers.state('connected');
            failures = 0;
            setMembers(data.members, false);
            if (data.reset) safely(again);
            // Server messages come in their own list; the relay never puts a member's message there.
            for (const message of data.server ?? []) safely(handlers.server, message);
            for (const message of data.messages) safely((m) => handlers.message(m, m.uid), message);
            if (out.length || data.messages.length) lastActivity = Date.now();
        } catch (error) {
            sending = [];
            if (closed) return;
            pending = out.concat(pending);
            failures++;
            handlers.state('offline');
            if (failures === 1) console.warn('[multiplayer] Relay request failed', error);
        } finally {
            inFlight = false;
            if (!closed) {
                if (!pending.length) for (const fn of drain) fn();
                schedule();
            }
        }
    }

    function delay() {
        if (failures) return Math.min(10000, 500 * 2 ** Math.min(failures, 5));
        if (pending.length) return Math.max(0, MIN_GAP - (Date.now() - lastRequest));
        if (document.hidden) return QUIET * 2;
        return Date.now() - lastActivity < ACTIVE_FOR ? ACTIVE : QUIET;
    }

    function schedule() {
        if (closed || inFlight) return;
        const ms = delay();
        const at = Date.now() + ms;
        if (timer && timerAt <= at) return;
        clearTimeout(timer);
        timerAt = at;
        timer = setTimeout(tick, ms);
    }

    /** Sends the leave: with messages, a sync request that leaves; without, a leave request. */
    function sendLeave(messages) {
        if (!messages.length) {
            post('leave', { conn }, { keepalive: true }).catch(() => {});
            return;
        }
        const body = { conn, cursor, messages, leave: true };
        // A keepalive request survives the page, but browsers limit its body to 64 KB.
        const keepalive = JSON.stringify(body).length < 60_000;
        post('sync', body, { keepalive }).catch(() => {});
    }

    const onVisible = () => schedule();
    document.addEventListener('visibilitychange', onVisible);
    tick();

    return {
        // No 10 KB limit here, but keep requests small enough to retry.
        chunk,
        send(message, key = null) {
            if (closed) return;
            const index = key === null ? -1 : pending.findIndex((entry) => entry.key === key);
            if (index >= 0) pending[index] = { message, key };
            else pending.push({ message, key });
            lastActivity = Date.now();
            schedule();
        },
        idle: () => !inFlight && pending.length === 0,
        onDrain(fn) {
            drain.add(fn);
            return () => drain.delete(fn);
        },
        leave({ flush = true } = {}) {
            closed = true;
            clearTimeout(timer);
            document.removeEventListener('visibilitychange', onVisible);
            // The last messages (destroy() sends the last batch just before) go with the leave, in one
            // request: two requests at page exit can arrive in either order. The messages of a sync in
            // flight go first.
            if (flush) pending = sending.concat(pending);
            const out = flush ? takeBatch().map((entry) => entry.message) : [];
            // While the join is on its way, it sends the leave when it completes (see join()).
            if (!conn) {
                leftover = out;
                return;
            }
            sendLeave(out);
        },
    };
}
