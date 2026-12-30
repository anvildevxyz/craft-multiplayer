// Unit tests for the idle rule: a hidden tab goes idle after the idle time; a visible tab never
// does; the tab wakes when it shows again.
// Run: node --test tests/unit/idle.test.mjs

import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { watchIdle } from '../../resources/js/idle.js';

mock.timers.enable({ apis: ['setTimeout'] });

const MINUTE = 60_000;

/** A fake document that the test can hide and show, and a watcher on it that records its calls. */
function tab({ timeout = 30 * MINUTE, hidden = false } = {}) {
    const doc = new EventTarget();
    doc.hidden = hidden;
    const calls = [];
    const watch = watchIdle({ timeout, doc, onIdle: () => calls.push('idle'), onActive: () => calls.push('active') });
    const setHidden = (value) => {
        doc.hidden = value;
        doc.dispatchEvent(new Event('visibilitychange'));
    };
    return { watch, calls, setHidden };
}

test('a hidden tab goes idle after the idle time, once', () => {
    const { watch, calls, setHidden } = tab();
    setHidden(true);
    mock.timers.tick(30 * MINUTE - 1);
    assert.deepEqual(calls, [], 'not before the idle time');
    mock.timers.tick(1);
    assert.deepEqual(calls, ['idle']);
    assert.equal(watch.idle(), true);
    mock.timers.tick(60 * MINUTE);
    assert.deepEqual(calls, ['idle'], 'only once');
    watch.stop();
});

test('a visible tab never goes idle', () => {
    const { watch, calls } = tab();
    mock.timers.tick(120 * MINUTE);
    assert.deepEqual(calls, []);
    watch.stop();
});

test('a tab that shows again before the idle time stays in the room, and the clock starts again', () => {
    const { watch, calls, setHidden } = tab();
    setHidden(true);
    mock.timers.tick(20 * MINUTE);
    setHidden(false);
    mock.timers.tick(20 * MINUTE);
    setHidden(true);
    mock.timers.tick(20 * MINUTE);
    assert.deepEqual(calls, [], 'the clock started again when the tab hid the second time');
    mock.timers.tick(10 * MINUTE);
    assert.deepEqual(calls, ['idle']);
    watch.stop();
});

test('the tab wakes when it shows again', () => {
    const { watch, calls, setHidden } = tab();
    setHidden(true);
    mock.timers.tick(30 * MINUTE);
    setHidden(false);
    assert.deepEqual(calls, ['idle', 'active']);
    assert.equal(watch.idle(), false);
    setHidden(true);
    mock.timers.tick(30 * MINUTE);
    assert.deepEqual(calls, ['idle', 'active', 'idle'], 'and goes idle again when it hides again');
    watch.stop();
});

test('a tab that is hidden when the watch starts goes idle too', () => {
    const { watch, calls } = tab({ hidden: true });
    mock.timers.tick(30 * MINUTE);
    assert.deepEqual(calls, ['idle']);
    watch.stop();
});

test('an idle time of 0 turns the timeout off', () => {
    const { watch, calls, setHidden } = tab({ timeout: 0 });
    setHidden(true);
    mock.timers.tick(24 * 60 * MINUTE);
    assert.deepEqual(calls, []);
    watch.stop();
});

test('stop() ends the watch', () => {
    const { watch, calls, setHidden } = tab();
    setHidden(true);
    watch.stop();
    mock.timers.tick(30 * MINUTE);
    assert.deepEqual(calls, []);
});
