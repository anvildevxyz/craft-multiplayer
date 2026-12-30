// Transport: syncs a session's Yjs document with the other members of its room.
//
// The room is a channel (channels.js): a Laravel presence channel over WebSocket, or the plugin's HTTP
// relay. The server only authorizes the join and relays messages. It never reads the document.
//
// Messages (whisper event "y"), each with the sender's Yjs client ID in `c`:
//   hello  { sv, j?, rid? }     "This is my state vector." `j`: the sender joins and needs the whole state;
//                               one ready member answers with `sync`. Without `j` (a reconnect, the gap
//                               check), each member that has something for the sender answers.
//   sync   { to, d, sv, us, rc?, rid? }  The update that `to` is missing, and the sender's state vector, so
//                               that `to` can send back what the sender is missing. `rc`: the other
//                               ready clients that the sender knows (settle()).
//   upd    { d, us, rid? }      A local change, batched, with the sender's update number.
//   beat   { us }               The sender's last update number, after a pause.
//   pull   { to, sv }           "`to`, send me what I miss of you" (a lost update, seen by its number).
//   need   { to, m, parts }     "`to`, send these parts of your message `m` again."
//   seeded { }                  An editor filled the room from its form: the watchers start again.
//   other types                 Passed to listeners from `listen()`, for example awareness (`aw`).
// `rid` is the room ID (sameRoom()), with `back` from a client that came back (comeBack()). A message of a ready
// client that is not a document message says `r: 1`; an awareness state (`aw`) says it only when the
// client is settled (settle()). Binary data is base64. A message larger than the
// channel's chunk size is sent in parts: { m, i, n }.
//
// Messages from the server (SERVER_TYPES, the same list as Relay::SERVER_TYPES) arrive on their own
// path and go to `onServer()` listeners. A member's message with one of those types is dropped: members
// cannot fake them.
//
// Before it applies a remote update (`upd`, `sync`), the transport checks it with the UpdateGuard
// (guard.js): an update that changes a field protected for its sender is dropped as a whole. The
// transport then drops every later update of that client, does not ask it for lost updates, and tells
// the `rejected` listeners once for each user.

import * as Y from 'yjs';
import { openChannel, postJson, readJson } from './channels.js';
import { fromBase64, toBase64 } from './bytes.js';
import { checkUpdate } from './guard.js';
import { openTabs } from './tabs.js';

/** Origin of transactions that apply remote updates. The binding writes those to the editor. */
export const REMOTE = { source: 'craft-multiplayer:remote' };

// How long a new member waits for a `sync` before it decides that it is first in the room.
const HELLO_WAIT = 1500;
// While a new client waits for the state of a ready member, it asks again this often (when nothing
// arrived). It never fills the room itself then: a large state can take some seconds to arrive.
const HELLO_AGAIN = 3000;
// Other users are in the room, but nothing from them arrived yet: their answer can take longer than
// HELLO_WAIT (the HTTP relay polls every 1.5 s, more when a tab is hidden or the server is slow). After
// this time, the new client decides that the others are gone and fills the room itself.
const SILENT_WAIT = 12000;
// A member answers the same client at most once in this time: a client that asks again soon after
// usually still receives the first answer.
const ANSWER_COOLDOWN = 4000;
// A member answers the same question of one client at most once in this time: a `pull`, a hello of a
// ready client, a `need` for one message. Each answer can be the full state, in many parts, and it goes
// through the outbox before the member's own edits. A client asks again after PULL_AGAIN or NEED_AFTER,
// or with its gap check at the earliest: this time is shorter than each of them.
const ASK_COOLDOWN = 1000;
// One member answers a hello with the full state: the lowest client ID at once, the next ones after
// this step for each rank, and not at all when they see another answer to the same client. Without
// this, every member sends the whole document, and with a rate limit the answers block the room's edits.
const ANSWER_STEP = 700;
// A client counts as present when it sent something in this time (awareness sends a heartbeat).
const PEER_SEEN = 30000;
// A client that sent nothing for this long is forgotten. Longer than the time after which its awareness
// state expires (awareness.js, EXPIRE), which reads `lastSeen()`.
const PEER_FORGET = 120000;
// Local updates in this period go out as one merged message.
const BATCH_MS = 40;
// How often the client looks for updates that wait for a lost message.
const GAP_CHECK_MS = 2000;
// A WebSocket member is checked only when they subscribe, and the server keeps the room's write-lock
// mark and the member's room list for 12 hours after that. A page in a WebSocket room says that it is
// still there this often (multiplayer/rooms/keep): the server checks the member again and renews both.
const KEEP_EVERY = 30 * 60 * 1000;
// A client that came back does not know for this long if its room is still the room (sameRoom()).
// Longer than the poll time of a hidden relay page (3 s), so that a member of the room can answer.
const BACK_WAIT = 5000;
// A new member that said hello counts as "waits too" for this long after its last hello. It says hello
// again every HELLO_WAIT to HELLO_AGAIN ms, and a relay page gets the hellos some seconds late.
const WAITING_SEEN = 2 * HELLO_AGAIN + HELLO_WAIT;
// The wait before a ready page asks for its channel again after an error, and the longest wait.
const REJOIN_AFTER = 5000;
const REJOIN_MAX = 60000;
// The document messages: only they say the room ID. The format of a room ID (newRoomId()).
const ROOM_TYPES = new Set(['hello', 'sync', 'upd']);
const ROOM_ID = /^[0-9a-z]{15}$/;
// The most update messages (parts) that a client keeps while it is not ready.
const HELD_MAX = 2000;
// Types that only this page gives to its `listen()` listeners: a member's message of one of them is dropped.
const LOCAL_TYPES = new Set(['leaving', 'rejected', 'full', 'reseed', 'restarted', 'settled']);
// A new member waits this long at most for the awareness states of the other members (settle()). A
// hidden tab can send its state late.
export const SETTLE_WAIT = 5000;
// The most ready clients that an answer names (`rc`).
const EXPECTED_MAX = 32;
// Types that only the server sends.
const SERVER_TYPES = new Set(['saved', 'applied', 'revoked', 'discarded', 'outside', 'ended', 'removed', 'claim-ended', 'comments']);
// The most parts of one message (about 12 MB at 6000 characters each), and of open messages.
const MAX_PARTS = 2000;
const MAX_OPEN = 200;
// Lost parts: a receiver whose parts stop for this long asks the sender for the missing ones, at most
// NEED_TRIES times. The sender keeps its multi-part messages for KEEP_SENT ms (at most KEEP_SENT_MAX).
const NEED_AFTER = 1500;
const NEED_TRIES = 5;
const KEEP_SENT = 60000;
const KEEP_SENT_MAX = 30;
// Completed multi-part messages that a receiver remembers, so that parts sent again start nothing.
const DONE_MAX = 500;
// Each member numbers its updates (us). After this long without an edit, it says its latest number
// once (beat). A member that sees a number it did not get asks that sender (pull): else a lost last
// update stays lost until the sender's next edit. An idle room sends no beats (Pusher and Ably count
// messages).
const BEAT_AFTER = 2000;
// A member asks the same sender again for a lost update after this time without an answer.
const PULL_AGAIN = 3000;
// A `sync` is an answer: this page accepts one while it joins, this long after its last hello, or
// while it waits for the answer to a pull.
const SYNC_WINDOW = 60000;

/** Tells if a Yjs document has every update of an encoded state vector. */
export function hasState(doc, vector) {
    const now = Y.decodeStateVector(Y.encodeStateVector(doc));
    return [...Y.decodeStateVector(vector)].every(([client, clock]) => (now.get(client) ?? 0) >= clock);
}

/** An update with no structs and no deletions. */
const isEmptyUpdate = (update) => update.length <= 2;

// The debug flag, localStorage['multiplayer:debug'] = '1', read when the script loads: handshake details
// in the console, and the test hooks of the end-to-end suites (cp.js).
export const DEBUG = (() => {
    try {
        return globalThis.localStorage?.getItem('multiplayer:debug') === '1';
    } catch {
        return false;
    }
})();
const debug = (...args) => DEBUG && console.info(`[multiplayer:debug] ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`);

/**
 * Connects a session to its room.
 *
 * Returns the transport (see the `return` at the end). Its `ready` resolves with { seed }: `seed` is
 * true when this client found no ready member and may fill empty fields from its own editors; with
 * `full: true` when a full room refused the page. `open` opens the room's channel (the unit tests give
 * a fake one). `Tabs` is the BroadcastChannel class of the browser, or nothing (tabs.js).
 */
export function connect(session, craft, open = openChannel, Tabs = globalThis.BroadcastChannel) {
    const { doc, context } = session;
    const me = doc.clientID;
    const members = new Map();
    // User IDs whose access the server revoked (the server message `revoked`).
    const revoked = new Set();
    const parts = new Map();
    // Multi-part messages this client sent: m → { message without part fields, chunks, at }.
    const sentParts = new Map();
    // Keys (sender:m) of multi-part messages that completed here.
    const done = new Set();
    // This client's update number, and the last update number seen from each sender.
    let us = 0;
    const lastUs = new Map();
    // Pulls that wait for an answer: sender → { number, at }.
    const pulls = new Map();
    let channel = null;
    let flushOnDrain = false;
    // The mode that openChannel() gave. A channel that falls back to the relay says its own (channel.mode).
    let mode = null;
    const currentMode = () => channel?.mode ?? mode;
    let isReady = false;
    let destroyed = false;
    let seq = 0;
    let helloTimer = null;
    // When this client first said hello, and when a part of a state for it last arrived.
    let helloStart = null;
    let syncPartAt = 0;
    let helloSentAt = 0;
    let slowJoinLogged = false;
    // What the channel said at the join of pages whose answer can be slow: { clients, wait }, or null
    // (`here`). The member list does not show a second tab of this page's user, and a hidden tab on the
    // HTTP relay polls late.
    let slowPages = null;
    // When this client last answered each client.
    const answered = new Map();
    // When this client last answered each question (ASK_COOLDOWN): 'pull:client', 'need:client:message' → when.
    const asked = new Map();
    /** True when this client did not answer the question in the last ASK_COOLDOWN ms; it counts as answered now. */
    function mayAnswer(question) {
        const now = Date.now();
        if (now - (asked.get(question) ?? -Infinity) < ASK_COOLDOWN) {
            debug('question skipped (cooldown)', { question });
            return false;
        }
        asked.set(question, now);
        return true;
    }
    // Other clients: client ID → when they last sent something.
    const peers = new Map();
    // Clients that are ready (they sent something other than a hello): client ID → when.
    const readyPeers = new Map();
    // Answers that wait: client ID → timer.
    const answers = new Map();
    let batch = [];
    let batchTimer = null;
    const listeners = new Map();
    const serverListeners = new Map();
    const addListener = (map, type, fn) => {
        if (!map.has(type)) map.set(type, new Set());
        map.get(type).add(fn);
    };
    const fire = (type, arg) => {
        for (const fn of listeners.get(type) ?? []) fn(arg);
    };
    // Clients that said hello as new members (`j`) while this client was not ready: client ID → when
    // they last did. They wait for the room's state too. They break the tie when two clients join at
    // the same time.
    const waiting = new Map();
    /** The clients that wait for the room's state too, by their last hello. */
    const waitingNow = () => [...waiting].filter(([, at]) => Date.now() - at < WAITING_SEEN).map(([client]) => client);
    // The server's member data of each user (name, protected fields: policy.js), by user ID as a string.
    // Kept after a member leaves: a late update of theirs is still checked.
    const users = new Map();
    const policyOf = (userId) => users.get(String(userId))?.protected ?? null;
    // Watchers: they see the room and change nothing. A watcher's page sends no document update
    // and answers no hello; the other pages drop every document update of a watcher, and do not wait
    // for a watcher's answer.
    const isWatcher = (userId) => users.get(String(userId))?.role === 'watch';
    const watcherClient = (client) => clientUsers.has(client) && isWatcher(clientUsers.get(client));
    const watching = () => isWatcher(context.userId);
    // The user of each Yjs client, from the sender ID that the server gives. The first one counts: a
    // message of another user with that client ID is dropped, so that a member cannot take over
    // another member's client.
    const clientUsers = new Map();
    /** Notes the user of a message's client. False: the client belongs to another user. */
    function noteClient(client, userId) {
        if (userId === null || !Number.isInteger(client)) return true;
        const known = clientUsers.get(client);
        if (known === undefined) clientUsers.set(client, userId);
        return known === undefined || known === userId;
    }
    /**
     * The user of a client, for the guard's check of an answer (guard.js `ownerOf`). Undefined (not
     * judged) for a client of a watcher: the pages drop every update of a watcher, so a watcher's change
     * in an answer is from the time when the user was an editor (the server changed their role).
     */
    const authorOf = (client) => (watcherClient(client) ? undefined : clientUsers.get(client));
    // The Yjs client IDs whose update the guard rejected → the clock where that update starts, and the
    // users that the `rejected` listeners know of. A client ID is enough: noteClient() drops the
    // messages of another user with that ID.
    const rejectedClients = new Map();
    const rejectedUsers = new Set();

    // The tries of a ready page to get its channel again after an error, and the timer of the next one.
    let rejoins = 0;
    let resubscribeTimer = null;

    let resolveReady;
    const ready = new Promise((resolve) => (resolveReady = resolve));

    // A member that just joined has no awareness state of the others for one round trip: by the leader
    // rule it would lead. So it is not settled until it has a state of each other ready client (or
    // SETTLE_WAIT passed). In that time it does not lead (settled(), cp.js), and its awareness states do
    // not say `r: 1`, so the others do not count it for the leader either: the leader from before goes on.
    let settled = false;
    let settleTimer = null;
    // The users and the clients whose awareness state arrived.
    const stateFrom = new Set();
    const stateOf = new Set();
    // The ready clients of the room: the member that answered the join, and those that it named (`rc`).
    // The server's member list has users, not clients: a user can have more than one tab, and a tab of
    // this page's own user is no other member there.
    const expected = new Set();
    const knowsAll = () =>
        channel?.membersUnknown !== true &&
        others().every((id) => stateFrom.has(String(id))) &&
        [...expected].every((client) => stateOf.has(client) || watcherClient(client) || rejectedClients.has(client));
    function settle() {
        if (settled || destroyed) return;
        settled = true;
        clearTimeout(settleTimer);
        fire('settled');
    }

    const emit = (name, detail) => document.dispatchEvent(new CustomEvent(`multiplayer:${name}`, { detail }));

    // Set when this client works alone: no broadcaster, or the room refused it. The page has no channel
    // then (workAlone()): no message goes out, so none is kept.
    let alone = null;

    // The room ID: the name of the history of the room's document. The seed makes it, and each member
    // takes it with the room's state. A room that a new seed filled again has a new one: a merge of the
    // two histories would put the content in twice (sameRoom()). It starts with the seed's time, so the
    // ID of a newer room is the larger text.
    let roomId = null;
    const newRoomId = () => Date.now().toString(36).padStart(9, '0') + Math.random().toString(36).slice(2, 8).padEnd(6, '0');
    // True from the time when the channel of this ready client joins again (a reconnect) until it knows
    // that its room is still the room: a member that did not leave says the same room ID, or no member
    // says another one for BACK_WAIT (comeBack()).
    let cameBack = false;
    let backTimer = null;
    // The message of another room that makes this client leave at the end of that time.
    let yieldTo = null;
    // The clients that said this client's room ID: one of them cannot be in another room.
    const inRoom = new Set();
    // The update messages that came while this client was not ready. They wait for the room's state:
    // only then does the client know which of them are of its room.
    let held = [];
    /**
     * The room ID as message fields, when this client knows it, with `back` while it came back. A page
     * that sends no room ID gets no check.
     */
    const rid = () => (roomId === null ? {} : { rid: roomId, ...(cameBack ? { back: 1 } : {}) });

    function becomeReady(seed) {
        if (isReady || destroyed) return;
        isReady = true;
        if (seed || alone || knowsAll()) settle();
        else settleTimer = setTimeout(settle, SETTLE_WAIT);
        if (seed && !alone) roomId = newRoomId();
        // A seed fills the room from its form: the updates of a room that it did not join stay out.
        if (seed) held = [];
        clearTimeout(helloTimer);
        emit('status', { room: context.room, state: alone ?? 'ready', seed });
        tabs.announce();
        // `full`: a full room refused this tab, for the notice of a tab that comes back from idle.
        resolveReady(alone === 'full' ? { seed, full: true } : { seed });
        // This client filled the room from its form because only watchers were here. Their state is
        // from before: tell them to take this one (`seeded`).
        if (seed && !alone && !watching() && [...members.keys()].some((id) => isWatcher(id))) send({ t: 'seeded', c: me, r: 1 });
    }

    // A channel can call here() before openChannel() resolves. Hold those messages until then.
    const early = [];
    function send(message, key = null) {
        if (channel) channel.send(message, key);
        else if (!alone) early.push([message, key]);
    }

    /**
     * This page works alone for the rest of the session: it leaves its channel, and encodes and keeps
     * no updates. A channel that stays open joins again at each reconnect, and the page would then merge
     * a document that does not have the room's history into the room: the content would be there twice.
     */
    function workAlone(state) {
        alone = state;
        tabs.close();
        clearTimeout(settleTimer);
        if (isReady) settle();
        early.length = 0;
        doc.off('update', onDocUpdate);
        clearTimeout(batchTimer);
        clearTimeout(backTimer);
        clearTimeout(resubscribeTimer);
        batch = [];
        held = [];
        parts.clear();
        channel?.leave({ flush: false });
        channel = null;
        mode = null;
    }

    /** Forgets kept multi-part messages that are too old, or too many. */
    function pruneSent() {
        for (const [key, entry] of sentParts) {
            if (sentParts.size > KEEP_SENT_MAX || Date.now() - entry.at > KEEP_SENT) sentParts.delete(key);
        }
    }

    function sendBytes(type, bytes, extra = {}) {
        const data = toBase64(bytes);
        const size = channel?.chunk ?? 6000;
        const n = Math.max(1, Math.ceil(data.length / size));
        const m = ++seq;
        const chunks = [];
        for (let i = 0; i < n; i++) chunks.push(data.slice(i * size, (i + 1) * size));
        if (n > 1) {
            sentParts.set(m, { base: { t: type, c: me, m, n, ...extra }, chunks, at: Date.now() });
            pruneSent();
        }
        for (let i = 0; i < n; i++) send({ t: type, c: me, m, i, n, d: chunks[i], ...extra });
    }

    /** Sends `to` the update `missing` that it lacks, with this client's state vector. */
    function sendSync(to, missing) {
        if (watching()) return;
        // `us`: the answer holds this client's updates up to that number.
        const now = Date.now();
        const rc = [...readyPeers].filter(([client, at]) => client !== to && now - at < PEER_SEEN && !watcherClient(client)).map(([client]) => client);
        sendBytes('sync', missing, { to, sv: toBase64(Y.encodeStateVector(doc)), us, ...(rc.length ? { rc: rc.slice(0, EXPECTED_MAX) } : {}), ...rid() });
    }

    /** Sends a local update with the next update number, and says that number again after a pause. */
    function sendUpdate(update) {
        if (watching()) return;
        sendBytes('upd', update, { us: ++us, ...rid() });
        beatLater();
    }

    /** Sends the batched local updates as one message. */
    function sendBatch() {
        const update = batch.length === 1 ? batch[0] : Y.mergeUpdates(batch);
        batch = [];
        sendUpdate(update);
    }

    /** The members without those whose access the server revoked. */
    const visibleMembers = () => [...members.values()].filter((m) => !revoked.has(String(m.id)));
    const emitMembers = () => emit('members', { room: context.room, members: visibleMembers() });

    /** Sends parts of a recent multi-part message again, for a member that missed them. */
    function resend(m, indexes) {
        const entry = sentParts.get(m);
        if (!entry || !Array.isArray(indexes)) return;
        debug('resend', { m, parts: indexes.length });
        for (const i of indexes.slice(0, MAX_PARTS)) {
            if (Number.isInteger(i) && i >= 0 && i < entry.chunks.length) send({ ...entry.base, i, d: entry.chunks[i] });
        }
    }

    /**
     * Notes the update number `number` from `sender`. `expected` is the number that this client should
     * already have from it: when it has less, an update was lost, and it asks the sender.
     */
    function seen(sender, number, expected) {
        if (!isReady || !Number.isInteger(sender)) return;
        const last = lastUs.get(sender);
        // The first number from a sender, in an update: the state this client joined with holds what
        // came before. In a beat (expected === number), this client cannot tell if it has that update:
        // it asks one time.
        if (last === undefined && expected < number) {
            lastUs.set(sender, number);
            return;
        }
        if (last !== undefined && expected <= last) {
            lastUs.set(sender, Math.max(last, number));
            return;
        }
        // A gap: ask the sender (again, after some time without an answer). The number moves on when
        // its answer is here.
        const pull = pulls.get(sender) ?? { number: 0, at: 0 };
        pull.number = Math.max(pull.number, number);
        pulls.set(sender, pull);
        if (Date.now() - pull.at < PULL_AGAIN) return;
        pull.at = Date.now();
        debug('pull', { from: sender, last: last ?? null, expected });
        send({ t: 'pull', c: me, to: sender, sv: toBase64(Y.encodeStateVector(doc)) });
    }

    /** Asks the senders of stalled multi-part messages for the parts that did not arrive. */
    function askForMissingParts() {
        const now = Date.now();
        for (const [key, entry] of parts) {
            if (now - entry.last < NEED_AFTER) continue;
            // No answer to the last question, or nobody to ask: the message does not complete.
            if (entry.asks >= NEED_TRIES || !Number.isInteger(entry.c)) {
                parts.delete(key);
                continue;
            }
            const missing = [];
            for (let i = 0; i < entry.chunks.length && missing.length < 500; i++) if (entry.chunks[i] === undefined) missing.push(i);
            entry.asks++;
            entry.last = now;
            debug('need', { from: entry.c, m: entry.m, missing: missing.length });
            send({ t: 'need', c: me, to: entry.c, m: entry.m, parts: missing });
        }
    }

    /** Returns the bytes of a message when all its parts are here, else null. */
    function assemble(message) {
        if (!Number.isInteger(message.n) || message.n < 1 || message.n > MAX_PARTS) return null;
        if (!Number.isInteger(message.i) || message.i < 0 || message.i >= message.n || typeof message.d !== 'string') return null;
        if (message.n === 1) return fromBase64(message.d);
        const key = `${message.c}:${message.m}`;
        if (done.has(key)) return null;
        // A member that sends parts and never finishes cannot fill the memory: drop the oldest.
        if (!parts.has(key) && parts.size >= MAX_OPEN) parts.delete(parts.keys().next().value);
        const entry = parts.get(key) ?? { got: 0, chunks: new Array(message.n), c: message.c, m: message.m, t: message.t, asks: 0, last: 0 };
        entry.last = Date.now();
        if (entry.chunks[message.i] === undefined) entry.got++;
        entry.chunks[message.i] = message.d;
        if (entry.got < message.n) {
            parts.set(key, entry);
            return null;
        }
        parts.delete(key);
        done.add(key);
        if (done.size > DONE_MAX) done.delete(done.values().next().value);
        return fromBase64(entry.chunks.join(''));
    }

    function hello() {
        if (destroyed) return;
        helloStart ??= Date.now();
        helloSentAt = Date.now();
        debug('hello', { me, joining: !isReady, others: othersPresent() });
        // j: this client joins and needs the whole state. Without it, it asks for what it misses.
        send({ t: 'hello', c: me, sv: toBase64(Y.encodeStateVector(doc)), ...(isReady ? rid() : { j: 1 }) });
        clearTimeout(helloTimer);
        helloTimer = setTimeout(onHelloTimeout, HELLO_WAIT);
    }

    function scheduleAnswer(client, stateVector) {
        // A client that came back gives its state to no new member before it knows its room: the state
        // can be the one of a room that ended.
        if (watching() || cameBack) return;
        const now = Date.now();
        if (now - (answered.get(client) ?? 0) < ANSWER_COOLDOWN) {
            debug('answer skipped (cooldown)', { to: client });
            return;
        }
        // Only a ready client answers: a client that only said hello holds no rank, and a watcher
        // does not answer.
        const rank = [...readyPeers].filter(([id, seen]) => id < me && id !== client && now - seen < PEER_SEEN && !watcherClient(id)).length;
        const answer = () => {
            answers.delete(client);
            if (destroyed || cameBack) return;
            answered.set(client, Date.now());
            debug('answer sent', { to: client });
            sendSync(client, Y.encodeStateAsUpdate(doc, fromBase64(stateVector)));
        };
        clearTimeout(answers.get(client));
        debug('answer scheduled', { to: client, rank });
        if (rank === 0) answer();
        else answers.set(client, setTimeout(answer, rank * ANSWER_STEP));
    }

    /** True while parts of a state for this client arrive, or are asked for again: it waits for the rest. */
    function receiving() {
        return Date.now() - syncPartAt < HELLO_WAIT || [...parts.values()].some((entry) => entry.t === 'sync' && entry.asks < NEED_TRIES);
    }

    function onHelloTimeout() {
        if (isReady || destroyed) return;
        // A watcher never fills the room from its form while an editor is here: it waits for the
        // editor's state. (An editor who sees only watchers fills the room, see `seeded`.)
        if (watching() && othersPresent()) {
            if (Date.now() - helloSentAt >= HELLO_AGAIN) hello();
            else helloTimer = setTimeout(onHelloTimeout, HELLO_WAIT);
            return;
        }
        // Another new member with a lower client ID decides first. Ask again until it is ready.
        if (waitingNow().some((id) => id < me)) {
            hello();
            return;
        }
        if (receiving()) {
            helloTimer = setTimeout(onHelloTimeout, HELLO_WAIT);
            return;
        }
        // A ready member is in the room, or can be (its answer can be slow): wait, and ask again. A seed
        // then would put the content in twice. This client fills the room at once only when every other
        // user is a new member too (all with a higher client ID, see above).
        const silent = !onlyNewMembers() && Date.now() - helloStart < SILENT_WAIT;
        // A page that fell back to the relay does not know the members on the WebSocket until their
        // mirrors join: it counts them as present (see channels.js, fallbackRelay).
        const present = othersPresent() || channel?.membersUnknown === true;
        // A page that the member list does not show as another user can be ready: the channel names more
        // pages than the new members that said hello, another page of this browser says that it is ready,
        // or a ready client sent something (a tab of this page's user in another browser). Its answer
        // can take `wait` ms. After that time the page is gone (a closed laptop, a tab that crashed, a
        // late message of a page that left), and this client fills the room.
        const named = waitingNow().length < (slowPages?.clients ?? 0) || tabs.ready() > 0 || someoneReady();
        const slow = named && Date.now() - helloStart < Math.max(SILENT_WAIT, slowPages?.wait ?? 0);
        if ((present && (someoneReady() || silent)) || slow) {
            if (Date.now() - helloStart > 20000 && !slowJoinLogged) {
                slowJoinLogged = true;
                console.info('[multiplayer] Still waiting for the state of the others in the room.');
            }
            if (Date.now() - helloSentAt >= HELLO_AGAIN) hello();
            else helloTimer = setTimeout(onHelloTimeout, HELLO_WAIT);
            return;
        }
        if ((present && !onlyNewMembers()) || named) debug('no answer from the others in the room: seed', { waited: Date.now() - helloStart });
        becomeReady(true);
    }

    /**
     * True when each other user who can answer has a client that said hello as a new member: then no
     * ready member is in the room. One such hello is not enough: the answer of a ready member can be
     * slow. A page that does not know all members (membersUnknown) cannot tell.
     */
    function onlyNewMembers() {
        const clients = waitingNow();
        if (!clients.length || channel?.membersUnknown === true) return false;
        const users = new Set(clients.map((client) => clientUsers.get(client)));
        // On a transport without sender IDs, a hello does not tell its user: `users` has no ID then.
        return others().every((id) => users.has(String(id)));
    }

    /**
     * True when a client that is ready sent something recently. Its answers to others count too: a ready
     * client that sends nothing else still answers a hello.
     */
    function someoneReady() {
        const now = Date.now();
        return [...readyPeers].some(([client, at]) => now - at < PEER_SEEN && !watcherClient(client));
    }

    /**
     * The other users in the room (by the server's member list) who can answer a hello. Tabs of the same
     * user, watchers and users whose access the server revoked do not count.
     */
    const others = () => visibleMembers().map((member) => member.id).filter((id) => String(id) !== String(context.userId) && !isWatcher(id));
    const othersPresent = () => others().length > 0;

    // The other pages of this browser in the room that can give its state (tabs.js). This page says
    // that it is one of them by the rule of scheduleAnswer(): a watcher answers no hello.
    const tabs = openTabs(context.room, me, () => isReady && !alone && !destroyed && !watching(), Tabs);

    /**
     * A client that left or that the guard rejected: it holds no rank any more, and it does not join.
     * What this client kept for its messages goes too, so that a long session does not keep each client
     * that it ever saw. Its user stays (clientUsers): the guard still judges the client's inserts in an
     * answer, and no other user can take the client ID.
     */
    function forgetPeer(client) {
        peers.delete(client);
        readyPeers.delete(client);
        waiting.delete(client);
        answered.delete(client);
        lastUs.delete(client);
        pulls.delete(client);
        inRoom.delete(client);
        expected.delete(client);
        for (const [key, entry] of parts) if (entry.c === client) parts.delete(key);
    }

    /** `sender`: the user ID that the server gives for the sender, or undefined. */
    function onMessage(message, sender) {
        if (destroyed || alone || !message || typeof message !== 'object' || message.c === me || SERVER_TYPES.has(message.t)) return;
        // A member whose access the server revoked: drop everything from them (the sender ID comes from
        // the server, so they cannot hide behind another one).
        if (sender != null && revoked.has(String(sender))) return;
        // Listeners read the sender from here, never from the message's own fields.
        message.sender = sender == null ? null : String(sender);
        if (!noteClient(message.c, message.sender)) {
            debug('client ID of another user', { c: message.c, sender: message.sender });
            return;
        }
        // A client whose update the UpdateGuard rejected: drop all its messages (guard()). They do not
        // keep its state either: awareness.js drops it at its next heartbeat, and it does not lead.
        if (rejectedClients.has(message.c)) return;
        // A client that says goodbye (awareness) is gone at once; it does not hold a rank any more.
        if (Number.isInteger(message.c)) {
            if (message.t === 'aw' && message.bye) {
                forgetPeer(message.c);
                if (isReady && !settled && knowsAll()) settle();
            } else {
                if (message.t === 'aw' && !settled) {
                    if (message.sender !== null) stateFrom.add(message.sender);
                    stateOf.add(message.c);
                    if (isReady && knowsAll()) settle();
                }
                peers.set(message.c, Date.now());
                // Only a client that is ready sends updates, answers, beats and a hello without `j`; its
                // other messages say r: 1.
                if (message.r === 1 || ['upd', 'sync', 'beat'].includes(message.t) || (message.t === 'hello' && !message.j)) {
                    if (!readyPeers.has(message.c)) debug('ready peer', { c: message.c, t: message.t, r: message.r ?? null });
                    readyPeers.set(message.c, Date.now());
                    waiting.delete(message.c);
                }
            }
        }
        handleSafely(message);
    }

    /** Handles a message. A bad message from one member must not stop the messages after it. */
    function handleSafely(message) {
        try {
            handleMessage(message);
        } catch (error) {
            console.warn('[multiplayer] Dropped a message that could not be applied', message.t, error);
        }
    }

    /**
     * The server refused this member of the room (a 403 answer of the heartbeat or of the relay). `full`:
     * the member's place went to another editor, for the `full` listeners. `server`: a moderator
     * removed the user. Else the same as the server message `revoked`.
     */
    function refused(answer) {
        const server = answer?.server;
        if (answer?.full === true) fire('full');
        else if (server?.t === 'removed' && String(server.userId) === String(context.userId)) onServer(server);
        else onServer({ t: 'revoked', userId: context.userId });
    }

    function onServer(message) {
        if (destroyed || !message || !SERVER_TYPES.has(message.t)) return;
        debug('server message', { t: message.t, by: message.by?.id ?? null, listeners: serverListeners.get(message.t)?.size ?? 0 });
        // A removed member is a revoked member for the room: their messages are dropped.
        if ((message.t === 'revoked' || message.t === 'removed') && message.userId != null) {
            const id = String(message.userId);
            revoked.add(id);
            if (members.delete(id) || members.delete(Number(id))) emitMembers();
        }
        for (const fn of serverListeners.get(message.t) ?? []) {
            try {
                fn(message);
            } catch (error) {
                console.error('[multiplayer] A server message listener failed', message.t, error);
            }
        }
    }

    /**
     * This ready client came back to the channel. For BACK_WAIT it does not know if its room is still the
     * room: it says `back`, gives its state to no new member, and leaves at once for no message. At the
     * end it leaves when a member of another room told it to (yieldTo), else its room is the room.
     */
    function comeBack() {
        inMyRoom();
        cameBack = true;
        backTimer = setTimeout(() => {
            const message = yieldTo;
            inMyRoom();
            if (message && !destroyed) leaveRoom(message);
        }, BACK_WAIT);
    }

    /** This client knows that its room is the room. */
    function inMyRoom() {
        cameBack = false;
        yieldTo = null;
        clearTimeout(backTimer);
    }

    /** Leaves the room for the room of `message`: a watcher starts again, an editor stays out (cp.js). */
    function leaveRoom(message) {
        console.info('[multiplayer] The room started again without this page. The page leaves the room.');
        const type = watching() ? 'reseed' : 'restarted';
        workAlone('local');
        fire(type, message);
    }

    /**
     * Checks the room ID of a document message, when this client is ready. False: the sender's document
     * has the history of another room (the room was filled again while a page was away), so the two
     * documents must not merge, and this client drops the message. One of the two pages leaves the room,
     * and both decide the same from the message:
     *
     * - A watcher always leaves for the room of an editor, and no page leaves for a watcher.
     * - Of two editors, the one that came back (`back`) leaves. A page that came back waits for the end
     *   of its BACK_WAIT: a member of its own room that did not leave can still say that the room is there.
     * - When both came back, or neither did, the page of the newer room leaves (an older room was there
     *   when the seed of the newer one filled it).
     *
     * The page that stays tells the sender its room ID. A client that said this client's room ID before
     * cannot be in another room: its other room ID is ignored.
     */
    function sameRoom(message) {
        const theirs = message.rid;
        if (!isReady || !ROOM_TYPES.has(message.t) || typeof theirs !== 'string' || !ROOM_ID.test(theirs)) return true;
        const fromWatcher = watcherClient(message.c);
        // The member that answered this client's join sent no room ID: take the first one after it.
        if (roomId === null && !fromWatcher) roomId = theirs;
        if (roomId === null) return true;
        if (theirs === roomId) {
            if (!fromWatcher) {
                inRoom.add(message.c);
                if (message.back !== 1) inMyRoom();
            }
            return true;
        }
        if (inRoom.has(message.c)) {
            debug('another room ID from a client of this room', { from: message.c, t: message.t });
            return false;
        }
        const leaves = !fromWatcher && (watching() || (cameBack === (message.back === 1) ? roomId > theirs : cameBack));
        debug('message of another room', { from: message.c, t: message.t, theirs, mine: roomId, leaves });
        if (!leaves) {
            // An answer with no content: its room ID is the message. A watcher sends no answer.
            if (Date.now() - (answered.get(message.c) ?? 0) >= ANSWER_COOLDOWN) {
                answered.set(message.c, Date.now());
                sendSync(message.c, Y.encodeStateAsUpdate(doc, Y.encodeStateVector(doc)));
            }
        } else if (cameBack && !watching()) {
            yieldTo ??= message;
        } else {
            leaveRoom(message);
        }
        return false;
    }

    function handleMessage(message) {
        if (!sameRoom(message)) return;
        switch (message.t) {
            case 'hello': {
                fire('hello', message);
                if (!isReady) {
                    // A hello without `j` is from a ready member (a reconnect, the gap check). A watcher
                    // does not fill the room: it does not break a tie.
                    if (message.j && !watcherClient(message.c)) waiting.set(message.c, Date.now());
                    debug('hello while not ready', { from: message.c });
                    return;
                }
                if (message.j) {
                    scheduleAnswer(message.c, message.sv);
                    // No cooldown for a member that came back: each reconnect needs its own answer, because
                    // the answer to the hello before can be lost with the connection.
                } else if (!watching() && (message.back === 1 || mayAnswer(`hello:${message.c}`))) {
                    // A member that misses something (a lost message, a reconnect): each member sends
                    // what it has and the member lacks. A member that has something this client lacks
                    // (edits made offline) also gets an answer, empty or not: it sends back what the
                    // answer's state vector lacks. So does a member that came back: the room ID in the
                    // answer says that its room is still there.
                    const theirs = fromBase64(message.sv);
                    const missing = Y.encodeStateAsUpdate(doc, theirs);
                    if (!isEmptyUpdate(missing) || !hasState(doc, theirs) || message.back === 1) sendSync(message.c, missing);
                }
                return;
            }
            case 'sync': {
                if (message.to !== me) {
                    // Another member answers this client: no second answer.
                    if (answers.has(message.to)) {
                        debug('answer cancelled', { to: message.to, by: message.c });
                        clearTimeout(answers.get(message.to));
                        answers.delete(message.to);
                    }
                    return;
                }
                const update = assemble(message);
                if (!update) {
                    syncPartAt = Date.now();
                    if (message.i === 0) debug('sync parts start', { from: message.c, n: message.n });
                    return;
                }
                debug('sync complete', { from: message.c });
                // Only an answer to this page's join, hello or pull: an answer holds the changes of other
                // members, which the guard can check less (guard.js).
                if (isReady && Date.now() - helloSentAt > SYNC_WINDOW && !pulls.has(message.c)) {
                    debug('sync without a question', { from: message.c });
                    return;
                }
                // The state of the room: the inserts of other members' clients count as theirs.
                if (!guard(message, update, authorOf)) return;
                const number = Math.max(pulls.get(message.c)?.number ?? 0, Number.isInteger(message.us) ? message.us : 0);
                if (pulls.has(message.c) || Number.isInteger(message.us)) lastUs.set(message.c, Math.max(lastUs.get(message.c) ?? 0, number));
                pulls.delete(message.c);
                applyRemote(update);
                // A new member takes the room ID with the room's state.
                if (!isReady && typeof message.rid === 'string') roomId = message.rid;
                if (!isReady) {
                    expected.add(message.c);
                    if (Array.isArray(message.rc)) for (const client of message.rc.slice(0, EXPECTED_MAX)) if (Number.isInteger(client) && client !== me) expected.add(client);
                }
                // After a reconnect, this client can have changes the other member has not seen: only its
                // own. The other members' changes come from them; in an `upd` they would count as this
                // client's (guard.js).
                const theirs = watching() ? null : Y.encodeStateAsUpdate(doc, ownChangesSince(fromBase64(message.sv)));
                if (theirs && !isEmptyUpdate(theirs)) sendUpdate(theirs);
                becomeReady(false);
                // The updates that waited for this state (none for a client that was ready already):
                // sameRoom() drops those of another room.
                for (const waited of held.splice(0)) handleSafely(waited);
                return;
            }
            case 'upd': {
                // Not ready: this client does not know its room, and an update of another room would
                // put the content in twice. The update waits for the room's state.
                if (!isReady) {
                    if (held.length < HELD_MAX) held.push(message);
                    return;
                }
                const update = assemble(message);
                if (!update) return;
                if (!guard(message, update)) {
                    missed(message);
                    return;
                }
                applyRemote(update);
                if (Number.isInteger(message.us)) seen(message.c, message.us, message.us - 1);
                return;
            }
            case 'beat': {
                if (Number.isInteger(message.us)) seen(message.c, message.us, message.us);
                return;
            }
            case 'pull': {
                if (message.to !== me || typeof message.sv !== 'string' || watching() || !mayAnswer(`pull:${message.c}`)) return;
                debug('pull answered', { to: message.c });
                sendSync(message.c, Y.encodeStateAsUpdate(doc, fromBase64(message.sv)));
                return;
            }
            case 'seeded': {
                // An editor filled the room from its form. A watcher's state is from before: a ready
                // watcher starts its session again (the `reseed` listeners, cp.js); one that waits asks now.
                if (!watching() || watcherClient(message.c)) return;
                if (!isReady) hello();
                else fire('reseed', message);
                return;
            }
            case 'need': {
                if (message.to === me && mayAnswer(`need:${message.c}:${message.m}`)) resend(message.m, message.parts);
                return;
            }
            default:
                if (!LOCAL_TYPES.has(message.t)) fire(message.t, message);
        }
    }

    /**
     * Applies a remote update. Yjs merges the update before it calls the observers: an observer that
     * fails must not stop the work after the update (the join, the update numbers). An update that Yjs
     * cannot read is dropped with its message.
     */
    function applyRemote(update) {
        try {
            Y.applyUpdate(doc, update, REMOTE);
        } catch (error) {
            try {
                Y.decodeUpdate(update);
            } catch {
                throw error;
            }
            console.warn('[multiplayer] An observer of a remote update failed', error);
        }
    }

    /**
     * Checks a remote update with the UpdateGuard. False: drop it. A sender without a user ID from the
     * server cannot be checked (a transport without sender IDs).
     */
    function guard(message, update, ownerOf = null) {
        if (message.sender === null) return true;
        // A sender whose member data did not arrive yet: drop the update without blame, as below.
        if (!users.has(message.sender)) {
            debug('update of a user without member data', { from: message.c, sender: message.sender });
            return false;
        }
        // A watcher sends no document update: one from a watcher is forged. Its protected fields (all)
        // would catch a change of a field too, but not of a root that is no field (`authors`).
        if (isWatcher(message.sender)) {
            reject(message, update, ['**']);
            return false;
        }
        // Nothing to check when the users that the check would judge may change every field: in most
        // rooms, nobody has protected fields.
        const limited = (userId) => Object.keys(policyOf(userId) ?? {}).length > 0;
        if (ownerOf ? ![...new Set(clientUsers.values())].some(limited) : !limited(message.sender)) return true;
        const verdict = checkUpdate(doc, update, { policyOf, sender: message.sender, ownerOf });
        if (verdict.ok) return true;
        // A change whose place is not known yet: drop it without blame. A repair brings it again,
        // with what it needs.
        if (verdict.unknown) {
            debug('update waits for its parent', { from: message.c, t: message.t });
            return false;
        }
        // An answer passes on the changes of others: drop only this answer, and name their authors.
        if (ownerOf) {
            const names = verdict.users.map((id) => users.get(id)?.name ?? `user ${id}`);
            console.warn(`[multiplayer] Dropped an answer of user ${message.sender}: it holds changes of ${names.join(', ')} to fields that are protected for them:`, verdict.paths);
            return false;
        }
        reject(message, update, verdict.paths);
        return false;
    }

    /** Drops all later messages of a member's client, and tells the listeners one time for each user. */
    function reject(message, update, paths) {
        // The client's updates before this one were allowed: one that got lost is still asked for.
        // onMessage() drops the later messages of the client, so this runs one time for each client.
        const from = Y.parseUpdateMeta(update).from.get(message.c);
        rejectedClients.set(message.c, from ?? Y.getState(doc.store, message.c));
        forgetPeer(message.c);
        const member = users.get(message.sender);
        console.warn(`[multiplayer] Dropped an update of ${member?.name ?? 'a member'} (user ${message.sender}, client ${message.c}): it changes fields that are protected for them:`, paths);
        if (!rejectedUsers.has(message.sender)) {
            rejectedUsers.add(message.sender);
            fire('rejected', { userId: message.sender, name: member?.name ?? null, paths });
        }
    }

    /**
     * An update that this page dropped without blame (the guard could not check it yet): ask its sender
     * again, as for a lost update (seen()), also when it was the first update of that sender.
     */
    function missed(message) {
        if (!Number.isInteger(message.us) || rejectedClients.has(message.c)) return;
        if (!lastUs.has(message.c)) lastUs.set(message.c, message.us - 1);
        seen(message.c, message.us, message.us);
    }

    /** A state vector for an answer of this client's own changes only: the other clients as they are here. */
    function ownChangesSince(stateVector) {
        const theirs = Y.decodeStateVector(stateVector);
        for (const [client, clock] of Y.decodeStateVector(Y.encodeStateVector(doc))) if (client !== me) theirs.set(client, clock);
        return Y.encodeStateVector(theirs);
    }

    function flush() {
        batchTimer = null;
        if (!batch.length || !isReady) return;
        // While the channel holds messages back (a rate limit, a request in flight), keep collecting:
        // the updates merge into one message when it is free.
        if (channel && !channel.idle()) {
            flushOnDrain = true;
            return;
        }
        sendBatch();
    }

    function onDocUpdate(update, origin) {
        if (origin === REMOTE || destroyed) return;
        batch.push(update);
        batchTimer ??= setTimeout(flush, BATCH_MS);
    }

    // Also before this client is ready: the state it joins with can come in parts.
    // Kept multi-part messages also expire in a quiet room, where no new one prunes them.
    const needTimer = setInterval(() => {
        if (!alone && !destroyed && parts.size) askForMissingParts();
        if (sentParts.size) pruneSent();
        const now = Date.now();
        for (const [question, at] of asked) if (now - at >= ASK_COOLDOWN) asked.delete(question);
        for (const [client, at] of peers) if (now - at > PEER_FORGET) forgetPeer(client);
    }, 1000);

    let beatTimer = null;
    /** Sends one beat when this client has not sent an update for BEAT_AFTER ms. */
    function beatLater() {
        clearTimeout(beatTimer);
        beatTimer = setTimeout(() => {
            if (isReady && !alone && !destroyed) send({ t: 'beat', c: me, us });
        }, BEAT_AFTER);
    }

    // The protected fields in this page's own presence data, from its newest join: undefined before
    // the join, {} for none. A second tab of the user can have joined with other fields.
    let joinedWith;
    // The heartbeat (KEEP_EVERY). The HTTP relay needs none: it checks each member while they poll. It
    // says the protected fields that this page joined with: the server compares them with the user's
    // fields now, and refuses a page that has an earlier field policy.
    const keepTimer = setInterval(async () => {
        if (destroyed || currentMode() !== 'echo') return;
        try {
            const response = await postJson(craft, 'multiplayer/rooms/keep', { room: context.room, ...(joinedWith ? { protected: joinedWith } : {}) });
            if (response.status === 403 && context.userId != null) refused(await readJson(response));
        } catch {
            // Offline: the next heartbeat tries again.
        }
    }, KEEP_EVERY);

    // A lost message leaves a gap: Yjs holds every later update that depends on it, and the document
    // stops. When updates still wait at the next check, ask the room again for what is missing.
    let gapSeen = false;
    const gapTimer = setInterval(() => {
        if (!isReady || alone || destroyed) return;
        // Updates that wait only for the rejected update of a client wait for ever: do not ask the room
        // for them. Ask for an allowed update of that client before it. Inserts and deletes can wait
        // (Yjs keeps the deletes as an update in V2 encoding).
        const missing = [...(doc.store.pendingStructs?.missing.keys() ?? [])];
        if (doc.store.pendingDs) missing.push(...Y.decodeUpdateV2(doc.store.pendingDs).ds.clients.keys());
        const stalled = missing.some((client) => Y.getState(doc.store, client) < (rejectedClients.get(client) ?? Infinity));
        if (stalled && gapSeen) {
            console.info('[multiplayer] Updates wait for a lost message. Asking the room again.');
            hello();
        }
        gapSeen = stalled;
    }, GAP_CHECK_MS);

    function setMembers(list) {
        members.clear();
        for (const member of list) {
            members.set(member.id, member);
            users.set(String(member.id), { name: member.name ?? null, protected: member.protected ?? [], role: member.role === 'watch' ? 'watch' : 'edit' });
        }
        emitMembers();
    }

    doc.on('update', onDocUpdate);

    const onState = (state) => {
        if (destroyed || alone) return;
        emit('status', { room: context.room, state: state === 'connected' ? (isReady ? 'ready' : 'connecting') : state });
    };

    emit('status', { room: context.room, state: 'connecting' });
    // The edit page knows already that the room refuses this user (context.denied): no join request.
    const opener = context.denied ? async () => ({ disabled: 'denied' }) : open;
    opener(craft, context.room, {
        // The users whose access the server revoked before this page joined: their messages are
        // dropped from the start. This page's own user is never on it: the server takes a user off the
        // list when they join with access.
        revoked(ids) {
            for (const id of ids) if (String(id) !== String(context.userId)) revoked.add(String(id));
        },
        // `here` runs on every (re)join. Say hello each time, so a reconnect catches up.
        // `stayed`: the page did not leave the channel (the list has more members). `slow`: see slowPages.
        here(list, stayed = false, slow = null) {
            if (destroyed || alone) return;
            slowPages = slow;
            if (isReady && !stayed) comeBack();
            if (rejoins) {
                rejoins = 0;
                clearTimeout(resubscribeTimer);
                onState('connected');
            }
            const own = list.find((member) => String(member.id) === String(context.userId))?.protected;
            joinedWith = own && typeof own === 'object' && !Array.isArray(own) ? own : {};
            setMembers(list);
            hello();
        },
        joining(member) {
            if (destroyed) return;
            // The server checked this new join: a revoked user whose access came back is a member again.
            // Only `joining` counts. `here` also lists a revoked page that never left the channel.
            revoked.delete(String(member.id));
            setMembers([...[...members.values()].filter((m) => m.id !== member.id), member]);
        },
        leaving(member) {
            if (destroyed) return;
            setMembers([...members.values()].filter((m) => m.id !== member.id));
            for (const [client, userId] of clientUsers) if (userId === String(member.id)) forgetPeer(client);
            fire('leaving', member);
        },
        // A message that the channel kept over a rejoin goes out before the hello of that rejoin.
        kept(message) {
            if (message.rid !== undefined) message.back = 1;
        },
        message: onMessage,
        server: onServer,
        state: onState,
        error(error) {
            if (destroyed || alone) return;
            // The HTTP relay checks each member again while they poll: a 403 for a member that was already
            // in the room.
            if (error?.status === 403 && isReady && context.userId != null) {
                refused(error);
                return;
            }
            // No refusal (the WebSocket server starts again, a deploy, a lost request): a ready page keeps
            // its channel and asks again. It must not work alone for the rest of the session: the user
            // would not know that the edits reach nobody.
            if (isReady && channel?.rejoin && error?.status !== 401 && error?.status !== 403) {
                console.warn('[multiplayer] Cannot join the room again. The page tries again.', context.room, error);
                emit('status', { room: context.room, state: 'offline' });
                clearTimeout(resubscribeTimer);
                resubscribeTimer = setTimeout(() => channel?.rejoin(), Math.min(REJOIN_MAX, REJOIN_AFTER * 2 ** rejoins++));
                return;
            }
            console.error('[multiplayer] Cannot join the room', context.room, error);
            // The room is full, or another refusal. Without a room, the editors still work for this
            // user alone.
            workAlone(error?.full ? 'full' : 'error');
            if (isReady) emit('status', { room: context.room, state: alone });
            else becomeReady(true);
        },
    }).then((result) => {
        if (result.disabled !== undefined) {
            console.info('[multiplayer] Real-time sync is off:', result.disabled);
            // The room is full, or the page has a transport but its WebSocket client did not load.
            if (result.disabled === 'full' || result.disabled === 'error') workAlone(result.disabled);
            // No permission to co-edit in this section.
            else if (context.denied === 'section') workAlone('deniedSection');
            // No permission to co-edit, or no transport.
            else workAlone(result.denied ? 'denied' : 'local');
            becomeReady(true);
            return;
        }
        if (destroyed) {
            result.channel.leave();
            return;
        }
        // The room refused the page before its channel was here.
        if (alone) {
            result.channel.leave({ flush: false });
            return;
        }
        channel = result.channel;
        mode = result.mode;
        for (const [message, key] of early.splice(0)) channel.send(message, key);
        channel.onDrain(() => {
            if (!flushOnDrain) return;
            flushOnDrain = false;
            flush();
        });
        emit('status', { room: context.room, state: 'connecting', mode: result.mode });
    });

    return {
        ready,
        members: visibleMembers,
        /** When a client last sent a message of any type (Date.now()), or undefined. Awareness keeps its state. */
        lastSeen: (clientId) => peers.get(clientId),
        /** The protected fields of a user (policy.js), from the presence data that the server set, or null. */
        policyOf,
        /** The role of a user in the room: 'edit' or 'watch'; null when the user is not known. */
        roleOf: (userId) => users.get(String(userId))?.role ?? null,
        /** The protected fields of the user of a Yjs client, or null when the client is not known. */
        policyOfClient: (client) => (clientUsers.has(client) ? policyOf(clientUsers.get(client)) : null),
        /** 'echo' or 'http', or null while it connects or when it works alone. 'http' after a fallback. */
        mode: currentMode,
        /**
         * True when a message of the room can take the time of the HTTP relay: this page is on the relay,
         * or it is on the WebSocket and knows of a member on the relay (`auto` transport).
         */
        relay: () => currentMode() === 'http' || channel?.relayMembers === true,
        /** True while parts of the room's state arrive for this client, or are asked for again. */
        receiving,
        /** True when this ready client may lead: it knows the other members' awareness states (settle()). */
        settled: () => settled,
        /** The user IDs whose messages this page drops (for the e2e suites). */
        revokedUsers: () => [...revoked],
        /** True when this page's WebSocket did not connect, and it uses the HTTP relay (`auto` transport). */
        fallback: () => channel?.fallback === true,
        /** Sends a message of another type to the room. Small messages only: no parts. */
        whisper(message) {
            // Only the newest awareness state matters: it replaces one that still waits.
            if (!destroyed) send({ ...message, c: me, ...(isReady && (settled || message.t !== 'aw') ? { r: 1 } : {}) }, message.t === 'aw' ? 'aw' : null);
        },
        /** Listens for a server message of a type in SERVER_TYPES (for example `saved` or `revoked`). */
        onServer(type, fn) {
            addListener(serverListeners, type, fn);
        },
        /**
         * Calls fn(message) for whispers of a type, with the member for 'leaving', and with { userId,
         * name, paths } for 'rejected' (the guard dropped an update of that user; once for each user).
         */
        listen(type, fn) {
            addListener(listeners, type, fn);
        },
        /** Sends the batched local updates now (they would otherwise wait up to BATCH_MS). */
        flush() {
            clearTimeout(batchTimer);
            flush();
        },
        /**
         * Leaves the room. The last local changes go out before the channel closes, also while the
         * channel holds messages back. `flush: false` drops them instead (the server revoked this user).
         */
        destroy({ flush = true } = {}) {
            clearTimeout(batchTimer);
            if (flush && batch.length && isReady && !alone) sendBatch();
            destroyed = true;
            tabs.close();
            clearInterval(gapTimer);
            clearInterval(keepTimer);
            clearInterval(needTimer);
            clearTimeout(beatTimer);
            clearTimeout(helloTimer);
            clearTimeout(backTimer);
            clearTimeout(resubscribeTimer);
            clearTimeout(settleTimer);
            for (const timer of answers.values()) clearTimeout(timer);
            doc.off('update', onDocUpdate);
            channel?.leave({ flush });
            resolveReady({ seed: false });
        },
    };
}
