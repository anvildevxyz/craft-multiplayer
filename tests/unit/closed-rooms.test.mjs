// Unit test for the rooms that a page does not join: the room of an applied draft stays closed,
// and a room where live editing stopped stays closed only until the page shows another room.
// Run: node tests/unit/closed-rooms.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClosedRooms } from '../../resources/js/closed-rooms.js';

const ENTRY = 'multiplayer.entry.5.1';
const DRAFT = 'multiplayer.draft.9.1';

test('a room where live editing stopped opens again after the page showed another page', () => {
    const rooms = createClosedRooms();
    assert.equal(rooms.visit(ENTRY), false, 'a page may join its room');
    rooms.stop(ENTRY);
    assert.equal(rooms.visit(ENTRY), true, 'the page does not join the room again');
    assert.equal(rooms.visit(ENTRY), true, 'also at the next scan of the same page');
    assert.equal(rooms.visit(null), false, 'an Inertia visit to a page without a room');
    assert.equal(rooms.visit(ENTRY), false, 'back on the page: it joins again');
});

test('a visit to the page of another room opens the stopped room again', () => {
    const rooms = createClosedRooms();
    rooms.stop(ENTRY);
    assert.equal(rooms.visit('multiplayer.entry.6.1'), false);
    assert.equal(rooms.visit(ENTRY), false);
});

test('the room of an applied draft stays closed', () => {
    const rooms = createClosedRooms();
    rooms.apply(DRAFT);
    assert.equal(rooms.applied(DRAFT), true);
    assert.equal(rooms.visit(DRAFT), true);
    assert.equal(rooms.visit(null), false);
    assert.equal(rooms.visit(DRAFT), true, 'the draft does not exist any more');
    assert.equal(rooms.applied(ENTRY), false);
    rooms.stop(ENTRY);
    assert.equal(rooms.applied(ENTRY), false, 'a stopped room is not an applied draft');
});
