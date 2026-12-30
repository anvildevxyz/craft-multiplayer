// Unit test for the kept cards after a rebase (resources/js/form-cards.js withKept()):
// node tests/unit/kept-cards.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withKept } from '../../resources/js/form-cards.js';

test('puts a kept card after the card that was before it', () => {
    assert.deepEqual(withKept(['1', '2', '3'], ['1', 'y', '2', '3'], new Map([['y', null]])), ['1', 'y', '2', '3']);
});

test('puts a kept card at the end when the card before it is not in the list', () => {
    assert.deepEqual(withKept(['2', '3'], ['1', 'y', '2', '3'], new Map([['y', null]])), ['2', '3', 'y']);
});

test('keeps a kept card at the top, and keeps the order of two kept cards', () => {
    assert.deepEqual(withKept(['1', '2'], ['y', 'z', '1', '2'], new Map([['y', null], ['z', null]])), ['y', 'z', '1', '2']);
});

test('changes nothing when the list has the kept cards, or when there are none', () => {
    assert.deepEqual(withKept(['1', 'y', '2'], ['1', '2', 'y'], new Map([['y', null]])), ['1', 'y', '2']);
    assert.deepEqual(withKept(['1', '2'], ['1', 'x', '2'], new Map()), ['1', '2']);
});

test('puts a kept changed copy in the place of its card', () => {
    assert.deepEqual(withKept(['1', '2', '3'], ['1c', '2', '3'], new Map([['1c', '1']])), ['1c', '2', '3']);
});

test('puts a kept changed copy after its previous card when its card is not in the list', () => {
    assert.deepEqual(withKept(['2', '3'], ['2', '1c', '3'], new Map([['1c', '1']])), ['2', '1c', '3']);
});
