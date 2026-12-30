// The post-fix options of a CKEditor binding (binding.js, bind()): who writes the post-fixes of remote
// changes, and how long the others wait for them. Also the wait before a new slideout is filled.

import { FIX_FALLBACK } from './binding.js';

// How long a client that is not the leader waits for the leader's post-fix (a table cell that CKEditor
// adds after a merge) before it writes its own. The hold ends when the leader's post-fix arrives, so
// the wait is only the limit for a leader that left. It must be longer than the slowest leader: a leader
// on the HTTP relay needs two polls (one to get the change, one to send its post-fix), more on a slow
// server. With a shorter wait the cell is written twice, and the table gets a column more.
export const FIX_WAIT_RELAY = 8000;

// A client that opens a slideout tells the room first, and waits this long before it fills the
// slideout's empty fields: a member that opened it at the same time is then known, and only the leader
// of the scope fills them. One round trip of the transport: the HTTP relay polls every 1.5 s when the
// room is quiet.
export const SCOPE_WAIT = 300;
const SCOPE_WAIT_RELAY = 3000;

// The leader can be a member whose page does not have the field (an older page, a field that its layout
// does not draw). Then the other members write the post-fix after their wait. Each one waits one round
// trip longer than the member before it (by Yjs client ID): the first post-fix arrives before the next
// member writes its own, and the content is not there two times.
const MAX_TURNS = 5;
/** This client's place among the clients of the room that it knows, by Yjs client ID (0: the lowest). */
const turnOf = (session) => {
    const me = session.doc?.clientID;
    const others = session.awareness?.states?.() ?? [];
    return Math.min(MAX_TURNS, others.filter((state) => state.clientId < me).length);
};

/**
 * True when a message of the room can take the time of the HTTP relay: the page is on the relay (also
 * after a fallback), or a member of the room is (transport.relay()).
 */
const onRelay = (session) => session.transport?.relay?.() ?? session.transport?.mode() === 'http';

/**
 * The leader and the wait of a field's binding. scopeId is the slideout scope of the field, or null on
 * the page.
 *
 *   isLeader  the leader of the field's scope: in a slideout, only the members that have it open count.
 *             The page leader may not have the slideout open, and then nobody would write the post-fix.
 *             With `field`, only the members who may change the field count (session.leads()): a member
 *             with the field protected does not bind it.
 *   fixWait   read when a hold starts, not when the editor is bound: the page can fall back to the relay
 *             later, and a member on the relay can join. With the `auto` transport, a post-fix of a
 *             relay member comes through the relay bridge, also to a member on the WebSocket. Each client adds its turn (turnOf) times one
 *             round trip.
 */
export function postFixOptions(session, scopeId, field = null) {
    return {
        isLeader: () => (field !== null && session.leads ? session.leads(scopeId ?? null, field) : (session.awareness?.isLeader(scopeId ?? null) ?? true)),
        fixWait: () => (onRelay(session) ? FIX_WAIT_RELAY : FIX_FALLBACK) + turnOf(session) * scopeWait(session),
    };
}

/** How long a client waits after it opens a slideout, before it fills the slideout (SCOPE_WAIT). */
export const scopeWait = (session) => (onRelay(session) ? SCOPE_WAIT_RELAY : SCOPE_WAIT);
