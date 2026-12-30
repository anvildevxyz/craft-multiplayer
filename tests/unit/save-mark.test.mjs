// Unit tests for the mark of the page's own save (resources/js/save-mark.js).
// Run: node tests/unit/save-mark.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { markSaves, markVisit, ROOM_HEADER } from '../../resources/js/save-mark.js';

const ROOM = 'multiplayer.entry.12.1';
/** Inertia's `before` event, with the pending visit in its detail. */
const before = (visit) => Object.assign(new Event('inertia:before', { cancelable: true }), { detail: { visit } });

test('a writing visit gets the header in its own headers object', () => {
    const headers = { 'X-Other': '1' };
    const visit = { method: 'post', url: new URL('https://cp.test/admin/actions/elements/apply-draft'), headers };

    assert.equal(markVisit(visit, ROOM), true);
    // Inertia reads the same object after the event.
    assert.equal(visit.headers, headers);
    assert.deepEqual(headers, { 'X-Other': '1', [ROOM_HEADER]: ROOM });
});

test('a visit without headers gets them', () => {
    const visit = { method: 'POST' };
    assert.equal(markVisit(visit, ROOM), true);
    assert.deepEqual(visit.headers, { [ROOM_HEADER]: ROOM });
});

test('a GET visit, a visit without a method, and a page without a room get no header', () => {
    for (const visit of [{ method: 'get', headers: {} }, { headers: {} }]) {
        assert.equal(markVisit(visit, ROOM), false);
        assert.deepEqual(visit.headers, {});
    }
    const post = { method: 'post', headers: {} };
    assert.equal(markVisit(post, null), false);
    assert.deepEqual(post.headers, {});
    assert.equal(markVisit(null, ROOM), false);
});

test('the page marks its saves while it has a room, with the room of that moment', () => {
    const target = new EventTarget();
    let room = null;
    const stop = markSaves(target, () => room);

    const alone = { method: 'post', headers: {} };
    target.dispatchEvent(before(alone));
    assert.deepEqual(alone.headers, {}, 'no session: no mark');

    room = ROOM;
    const save = { method: 'post', headers: {} };
    const event = before(save);
    target.dispatchEvent(event);
    assert.equal(save.headers[ROOM_HEADER], ROOM);
    assert.equal(event.defaultPrevented, false, 'the visit goes on');

    room = 'multiplayer.asset.7.1';
    const next = { method: 'post', headers: {} };
    target.dispatchEvent(before(next));
    assert.equal(next.headers[ROOM_HEADER], 'multiplayer.asset.7.1');

    stop();
    const after = { method: 'post', headers: {} };
    target.dispatchEvent(before(after));
    assert.deepEqual(after.headers, {});
});

test('an event without a visit does nothing', () => {
    const target = new EventTarget();
    markSaves(target, () => ROOM);
    assert.doesNotThrow(() => target.dispatchEvent(new Event('inertia:before')));
});
