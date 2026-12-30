// Outbox: sends messages no faster than a rate limit.
//
// Pusher allows 10 client events per second for each connection, and Reverb can enforce a limit too.
// A message over the limit is lost, so the outbox holds messages back instead. It uses a sliding window:
// in any period of one second, at most `rate` messages go out.
//
// A message with a `key` replaces a queued message with the same key (awareness: only the newest state
// matters). Callers that can merge their own data (Yjs updates) wait for `idle()` instead of queueing.

// The services count the client events of one second.
const WINDOW = 1000;

export function createOutbox(send, { rate = Infinity, now = () => Date.now(), schedule = setTimeout, cancel = clearTimeout } = {}) {
    const queue = [];
    const sent = [];
    const drainListeners = new Set();
    let timer = null;
    let closed = false;

    const limited = Number.isFinite(rate) && rate > 0;
    // Even spacing: a burst of `rate` messages at once can arrive at the server together with the next
    // burst (network or CPU delays), and a server that counts in fixed windows (Reverb, Pusher) then
    // rejects some of them. One message every WINDOW / rate ms avoids that.
    const gap = limited ? WINDOW / rate : 0;
    let lastSent = -Infinity;
    // A hidden tab runs its timers late (once a second, later once a minute): with one message for each
    // run, a state of many parts would take minutes. A late run sends the messages of the time that it
    // lost too, but at most half the rate at once: two such bursts can arrive in one window of the server.
    const burst = limited ? Math.max(1, Math.floor(rate / 2)) : 1;
    // When the scheduled run was due, or null.
    let due = null;
    /** Milliseconds until the next message may go: the window has room, and the gap has passed. */
    const wait = (time) => Math.max(sent.length < rate ? 0 : WINDOW - (time - sent[0]), gap - (time - lastSent));

    function prune(time) {
        while (sent.length && time - sent[0] >= WINDOW) sent.shift();
    }

    function pump() {
        timer = null;
        if (closed) return;
        const time = now();
        prune(time);
        // The messages that the lost time allows, after the one that is due now.
        let late = limited && due !== null ? Math.min(burst - 1, Math.floor((time - due) / gap)) : 0;
        due = null;
        const mayGo = () => !limited || wait(time) <= 0 || (sent.length < rate && late-- > 0);
        while (queue.length && mayGo()) {
            const { message } = queue.shift();
            if (limited) {
                sent.push(time);
                lastSent = time;
            }
            send(message);
        }
        if (queue.length) {
            const ms = Math.max(1, wait(time));
            due = time + ms;
            timer = schedule(pump, ms);
            return;
        }
        for (const fn of drainListeners) fn();
    }

    return {
        /** Queues a message. With a key, it replaces a queued message with the same key. */
        push(message, key = null) {
            if (closed) return;
            if (key !== null) {
                const index = queue.findIndex((entry) => entry.key === key);
                if (index >= 0) {
                    queue[index] = { message, key };
                    return;
                }
            }
            queue.push({ message, key });
            if (!timer) pump();
        },
        /** True when a message can go out now. */
        idle() {
            if (queue.length) return false;
            if (!limited) return true;
            const time = now();
            prune(time);
            if (wait(time) <= 0) return true;
            // The window is full (or the gap has not passed) and nothing waits, so no send will run the
            // pump. Run it when a message may go: it fires onDrain, and the caller sends then.
            if (!timer && !closed) timer = schedule(pump, Math.max(1, wait(time)));
            return false;
        },
        /** Calls fn each time the queue is empty again. */
        onDrain(fn) {
            drainListeners.add(fn);
            return () => drainListeners.delete(fn);
        },
        /** Stops the outbox. With `flush`, the queued messages go out first, at once. */
        close({ flush = false } = {}) {
            if (flush && !closed) {
                for (const { message } of queue.splice(0)) send(message);
            }
            closed = true;
            queue.length = 0;
            if (timer) cancel(timer);
            timer = null;
        },
    };
}
