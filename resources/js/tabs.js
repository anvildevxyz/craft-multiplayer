// Tabs: the pages of one browser that are in the same room tell each other that they are there.
//
// A presence channel lists users, not pages: a new page cannot see another tab of its own user there.
// The pages of one browser share a BroadcastChannel for each room (same origin, no server). Messages,
// each with the sender's Yjs client ID in `c`:
//   who   "Who is in this room?" A new page asks when it starts its join.
//   here  "I can give the room's state." The answer to `who`, and what a page says when it becomes ready.
//   bye   The page left the room, or the browser froze it.
// Only a page that answers a hello (transport.js) says `here`: no watcher, no page that works alone.
// A page that crashed says no `bye`: the transport waits for a page from here for a limited time only.

/** The most pages that a page remembers: a script of the same origin cannot fill the memory. */
const TABS_MAX = 32;

const NONE = { ready: () => 0, announce() {}, close() {} };

/**
 * Opens the room's channel and asks who is there. `me`: the Yjs client ID of this page. `canAnswer()`:
 * true while this page can give the room's state. `Channel`: the BroadcastChannel class; a browser
 * without it gets an object that knows no page.
 *
 * Returns { ready(): the number of other pages that said `here`, announce(): says `here` when this
 * page can answer, close() }.
 */
export function openTabs(room, me, canAnswer, Channel) {
    if (typeof Channel !== 'function') return NONE;
    let channel;
    try {
        channel = new Channel(`multiplayer:${room}`);
    } catch {
        return NONE;
    }
    const ready = new Set();
    const say = (t) => {
        try {
            channel?.postMessage({ t, c: me });
        } catch {
            // A closed channel: the page leaves.
        }
    };
    const announce = () => {
        if (canAnswer()) say('here');
    };
    const bye = () => say('bye');
    function close() {
        if (!channel) return;
        bye();
        channel.onmessage = null;
        channel.close();
        channel = null;
        ready.clear();
        window.removeEventListener('pagehide', close);
        document.removeEventListener('freeze', bye);
        document.removeEventListener('resume', announce);
    }
    channel.onmessage = ({ data }) => {
        if (!data || typeof data !== 'object' || !Number.isInteger(data.c) || data.c === me) return;
        if (data.t === 'who') announce();
        else if (data.t === 'here' && (ready.size < TABS_MAX || ready.has(data.c))) ready.add(data.c);
        else if (data.t === 'bye') ready.delete(data.c);
    };
    // A page in the back-forward cache or a frozen page answers no hello.
    window.addEventListener('pagehide', close);
    document.addEventListener('freeze', bye);
    document.addEventListener('resume', announce);
    say('who');
    return { ready: () => ready.size, announce, close };
}
