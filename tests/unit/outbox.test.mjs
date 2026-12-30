// Unit test for the outbox: the rate limit holds in every one-second window, and keys replace.
// Run: node tests/unit/outbox.test.mjs

import assert from 'node:assert/strict';
import { createOutbox } from '../../resources/js/outbox.js';

// A fake clock: schedule() runs callbacks when the test moves the time.
// `throttle`: each timer runs this many ms after it was set at the earliest, as in a hidden tab.
function clock({ throttle = 0 } = {}) {
    let time = 0;
    let timers = [];
    return {
        now: () => time,
        schedule(fn, ms) {
            const timer = { at: time + Math.max(ms, throttle), fn };
            timers.push(timer);
            return timer;
        },
        cancel(timer) {
            timers = timers.filter((t) => t !== timer);
        },
        advance(ms) {
            const end = time + ms;
            for (;;) {
                timers.sort((a, b) => a.at - b.at);
                const next = timers[0];
                if (!next || next.at > end) break;
                timers.shift();
                time = next.at;
                next.fn();
            }
            time = end;
        },
    };
}

// No limit: everything goes out at once.
{
    const out = [];
    const box = createOutbox((m) => out.push(m));
    for (let i = 0; i < 50; i++) box.push(i);
    assert.equal(out.length, 50);
    assert.ok(box.idle());
}

// A limit of 8: never more than 8 in any window of 1000 ms, and nothing is lost.
{
    const c = clock();
    const times = [];
    const box = createOutbox((m) => times.push([c.now(), m]), { rate: 8, now: c.now, schedule: c.schedule, cancel: c.cancel });
    for (let i = 0; i < 30; i++) box.push(i);
    assert.equal(times.length, 1, 'the first goes out at once, the others at even intervals');
    assert.equal(box.idle(), false);
    c.advance(5000);
    assert.deepEqual(times.map(([, m]) => m), [...Array(30).keys()], 'all messages arrive, in order');
    for (const [t] of times) {
        const inWindow = times.filter(([u]) => u >= t && u < t + 1000).length;
        assert.ok(inWindow <= 8, `at most 8 in the window from ${t} ms (got ${inWindow})`);
    }
    for (let k = 1; k < times.length; k++) assert.ok(times[k][0] - times[k - 1][0] >= 125, `at least 125 ms between messages (${times[k - 1][0]} → ${times[k][0]})`);
}

// A hidden tab runs a timer once a second: a late run also sends the messages of the lost time, at
// most half the rate at once. 40 messages (a state in parts) take about 10 s, not 40 s, and no window of
// one second has more than 8.
{
    const c = clock({ throttle: 1000 });
    const times = [];
    const box = createOutbox((m) => times.push([c.now(), m]), { rate: 8, now: c.now, schedule: c.schedule, cancel: c.cancel });
    for (let i = 0; i < 40; i++) box.push(i);
    c.advance(11000);
    assert.deepEqual(times.map(([, m]) => m), [...Array(40).keys()], 'all messages went out in 11 s, in order');
    for (const [t] of times) {
        const inWindow = times.filter(([u]) => u >= t && u < t + 1000).length;
        assert.ok(inWindow <= 8, `at most 8 in the window from ${t} ms (got ${inWindow})`);
    }
    const bursts = new Map();
    for (const [t] of times) bursts.set(t, (bursts.get(t) ?? 0) + 1);
    assert.ok(Math.max(...bursts.values()) <= 4, 'at most half the rate at once');
}

// A key replaces the queued message with the same key, in its place.
{
    const c = clock();
    const out = [];
    const box = createOutbox((m) => out.push(m), { rate: 1, now: c.now, schedule: c.schedule, cancel: c.cancel });
    box.push('first');
    box.push('aw-1', 'aw');
    box.push('upd');
    box.push('aw-2', 'aw');
    box.push('aw-3', 'aw');
    c.advance(10000);
    assert.deepEqual(out, ['first', 'aw-3', 'upd']);
}

// onDrain fires when the queue is empty again.
{
    const c = clock();
    let drained = 0;
    const box = createOutbox(() => {}, { rate: 2, now: c.now, schedule: c.schedule, cancel: c.cancel });
    box.onDrain(() => drained++);
    box.push(1);
    box.push(2);
    box.push(3);
    const before = drained;
    c.advance(1000);
    assert.ok(drained > before, 'drain after the held message went out');
}

// A full window with an empty queue: idle() is false, and onDrain fires when the window has room,
// without another push. (The transport waits for this to send its merged Yjs update.)
{
    const c = clock();
    let drained = 0;
    const box = createOutbox(() => {}, { rate: 2, now: c.now, schedule: c.schedule, cancel: c.cancel });
    box.onDrain(() => drained++);
    box.push(1);
    box.push(2);
    const before = drained;
    assert.equal(box.idle(), false, 'the window is full');
    c.advance(1000);
    assert.ok(drained > before, 'drain fires when the window has room again');
    assert.equal(box.idle(), true);
}

// close() drops what waits.
{
    const c = clock();
    const out = [];
    const box = createOutbox((m) => out.push(m), { rate: 1, now: c.now, schedule: c.schedule, cancel: c.cancel });
    box.push(1);
    box.push(2);
    box.close();
    c.advance(5000);
    assert.deepEqual(out, [1]);
}

// close({ flush: true }) sends what waits, at once, then nothing more.
{
    const c = clock();
    const out = [];
    const box = createOutbox((m) => out.push(m), { rate: 1, now: c.now, schedule: c.schedule, cancel: c.cancel });
    box.push(1);
    box.push(2);
    box.push(3);
    box.close({ flush: true });
    assert.deepEqual(out, [1, 2, 3], 'the queued messages go out on close');
    box.push(4);
    c.advance(5000);
    assert.deepEqual(out, [1, 2, 3], 'nothing after close');
}

console.log('outbox: all checks passed');
