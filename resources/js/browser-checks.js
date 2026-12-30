// The browser checks of the "Test connection" button. Some errors only a browser finds: a WebSocket
// host or port that the browser cannot reach, client events that the WebSocket service does not relay, or
// relay requests that do not get through. The checks open two connections to the admin's test room
// (Rooms::testRoom() on the server: only that admin may join it) and send a message from one to the other.
//
// They use their own two Echo clients (the page's channel has one) and plain relay requests (an HTTP
// status shows in the result), with the same options and endpoints as an edit page (createEcho()).
//
// Each result has the same form as a server check result (src/Diagnostics/CheckResult.php):
// { name, status: 'pass' | 'warn' | 'fail' | 'skip', message, fix }. The messages and the fixes go through t(),
// as the server's do (Diagnostics::t()).

import { createEcho, loadConfig, loadEcho, postJson } from './channels.js';
import { t } from './i18n.js';

/** The checks, in the order of the results. */
const BROWSER_CHECKS = ['websocket', 'clientEvents', 'httpRelay'];

// How long a connection, a join and a message may take.
const TIMEOUT = 8000;

const result = (name, status, message, fix = '') => ({ name, status, message, fix });
const skip = (names, why) => names.map((name) => result(name, 'skip', why));
const token = () => Math.random().toString(36).slice(2);
const since = (start) => Math.round(performance.now() - start);

/** The promise, or a rejection after `ms`. */
function within(promise, ms) {
    let timer;
    const late = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(t('no answer in {seconds} s', { seconds: ms / 1000 }))), ms)));
    return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** The address of the WebSocket that the browser connects to, for a message: wss://host:port or Pusher's cluster. */
export function socketAddress(echo) {
    if (!echo?.wsHost) return t('Pusher (cluster {cluster})', { cluster: echo?.cluster ?? 'mt1' });
    return `${echo.forceTLS ? 'wss' : 'ws'}://${echo.wsHost}:${echo.forceTLS ? (echo.wssPort ?? 443) : (echo.wsPort ?? 80)}`;
}

/** Where to turn on client events, for each WebSocket service. */
function clientEventsFix(echo) {
    if (echo?.broadcaster === 'reverb') {
        return t('Reverb: set accept_client_events_from of the app in config/reverb.php to "members" (the default) or "all", and restart Reverb.');
    }
    if (!echo?.wsHost) return t('Pusher: open the app in the Pusher dashboard, then App Settings, and turn on "Enable client events".');
    return t('Soketi: set SOKETI_DEFAULT_APP_ENABLE_CLIENT_MESSAGES=true (or enable_client_messages of the app) and restart Soketi. Another server with the Pusher protocol: turn on its client events.');
}

/** Resolves when the Echo client is connected; rejects when it fails. */
function connected(client) {
    const connection = client.connector.pusher.connection;
    if (connection.state === 'connected') return Promise.resolve();
    let onState;
    return new Promise((resolve, reject) => {
        onState = ({ current }) => {
            if (current === 'connected') resolve();
            if (current === 'failed' || current === 'unavailable') reject(new Error(current));
        };
        connection.bind('state_change', onState);
    }).finally(() => connection.unbind('state_change', onState));
}

/** Joins the test room with an Echo client. Resolves to the channel; rejects with { status } of the channel auth. */
function joined(client, room) {
    return new Promise((resolve, reject) => {
        const channel = client
            .join(room)
            .here(() => resolve(channel))
            .error((error) => reject({ status: error?.status ?? null }));
    });
}

/**
 * The WebSocket checks: two connections connect and join the test room (`websocket`), and a client event
 * goes from one to the other (`clientEvents`).
 */
async function socketChecks(config, craft, room, timeout) {
    const address = socketAddress(config.echo);
    const failed = (message, fix) => [result('websocket', 'fail', message, fix), result('clientEvents', 'skip', t('Not run: the WebSocket check failed.'))];
    if (!(await loadEcho())) return failed(t('The WebSocket client (cp-echo.js) did not load.'), t('Reload the page, and check that the plugin files are published.'));

    const clients = [];
    try {
        clients.push(createEcho(config, craft), createEcho(config, craft));
        const start = performance.now();
        if (!(await within(Promise.all(clients.map(connected)), timeout).then(() => true, () => false))) {
            const fix = t('Check that the WebSocket server runs, and that the browser can reach this host and port (a firewall, a proxy, a TLS certificate). The browsers use the settings clientHost, clientPort and clientScheme, else the host, port and scheme of the broadcast connection.');
            return failed(t('The browser cannot connect to the WebSocket at {address}.', { address }), fix);
        }
        const channels = await within(Promise.all(clients.map((client) => joined(client, room))), timeout).catch((error) => error);
        if (!Array.isArray(channels)) {
            const why = channels?.status ? t('The channel auth answered HTTP {status}.', { status: channels.status }) : t('The WebSocket server did not answer.');
            const fix = t('Check the keys of the broadcast connection: the WebSocket server must have the same app key and secret as Craft.');
            return failed(`${t('The browser connected to {address}, but it cannot join the test room.', { address })} ${why}`, fix);
        }
        const socket = result('websocket', 'pass', t('The browser connected to {address} and joined the test room in {ms} ms.', { address, ms: since(start) }));

        const sent = token();
        const arrived = new Promise((resolve) => channels[1].listenForWhisper('diagnostics', (message) => message?.token === sent && resolve()));
        const eventStart = performance.now();
        channels[0].whisper('diagnostics', { token: sent });
        if (!(await within(arrived, timeout).then(() => true, () => false))) {
            const message = t('A client event from one test connection did not get to the other in {seconds} s. The WebSocket service does not relay client events, so nobody can co-edit.', { seconds: timeout / 1000 });
            return [socket, result('clientEvents', 'fail', message, clientEventsFix(config.echo))];
        }
        return [socket, result('clientEvents', 'pass', t('A client event got from one test connection to the other in {ms} ms.', { ms: since(eventStart) }))];
    } catch (error) {
        // An error (for example pusher-js without a key) is a result too: the server results stay in the list.
        return failed(t('The WebSocket client stopped with an error: {error}', { error: error.message }), t('Check the broadcaster check above: the key of the broadcast connection.'));
    } finally {
        // The server takes a connection that closes out of the room. No leave() first: its message can
        // come after the socket started to close, and the browser then logs an error.
        for (const client of clients) client.disconnect();
    }
}

/** The relay check: two relay connections join the test room, and a message goes from one to the other. */
async function relayCheck(craft, room, timeout) {
    const post = async (action, body) => {
        const response = await postJson(craft, `multiplayer/relay/${action}`, { room, ...body });
        if (!response.ok) throw new Error(`relay/${action}: HTTP ${response.status}`);
        return response.json();
    };
    const fix = t('Check the server checks above (the cache store and the relay), and the log in storage/logs. A proxy or a firewall must let POST requests to the action URL through.');
    const start = performance.now();
    const conns = [];
    try {
        const arrived = await within(
            (async () => {
                conns.push(...(await Promise.all([post('join', {}), post('join', {})])));
                const sent = token();
                await post('sync', { conn: conns[0].conn, cursor: conns[0].cursor, messages: [{ t: 'diagnostics', d: sent }] });
                const answer = await post('sync', { conn: conns[1].conn, cursor: conns[1].cursor, messages: [] });
                return (answer.messages ?? []).some((message) => message?.d === sent);
            })(),
            timeout,
        );
        return arrived
            ? result('httpRelay', 'pass', t('A test message got through the relay requests in {ms} ms.', { ms: since(start) }))
            : result('httpRelay', 'fail', t('A test message did not get through the relay requests.'), fix);
    } catch (error) {
        return result('httpRelay', 'fail', t('The relay requests failed: {error}.', { error: error.message }), fix);
    } finally {
        for (const { conn } of conns) post('leave', { conn }).catch(() => {});
    }
}

/**
 * Runs the browser checks in the test room `room` (from the diagnostics answer). The page's config
 * (actions/multiplayer/config) tells which checks apply: the WebSocket checks for the `echo` and `auto`
 * transports with a WebSocket, the relay check for the `http` transport and for the fallback of `auto`.
 * The two kinds run at the same time.
 */
export async function browserChecks(craft, room, { timeout = TIMEOUT } = {}) {
    const config = await loadConfig(craft, { fresh: true });
    if (!config.enabled) return skip(BROWSER_CHECKS, t('Not run: co-editing is off for this page ({reason}).', { reason: config.reason ?? 'off' }));

    const [socket, relay] = await Promise.all([
        config.mode === 'echo' ? socketChecks(config, craft, room, timeout) : skip(['websocket', 'clientEvents'], t('Not used: the transport does not use a WebSocket.')),
        config.mode === 'http' || config.fallback ? relayCheck(craft, room, timeout) : result('httpRelay', 'skip', t('Not used: the transport does not use the HTTP relay.')),
    ]);
    return [...socket, relay];
}
