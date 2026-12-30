// Unit test for the initials of a user's name (resources/js/avatars.js).
// Run: node tests/unit/avatars.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { initials } from '../../resources/js/avatars.js';

test('the initials are the first letters of the first two words', () => {
    assert.equal(initials('ann lee'), 'AL');
    assert.equal(initials('  Ann   Maria Lee '), 'AM');
    assert.equal(initials('élodie'), 'É');
    assert.equal(initials(''), '?');
    assert.equal(initials(null), '?');
});

test('an emoji at the start of a name stays whole', () => {
    assert.equal(initials('🦊 Fox'), '🦊F');
    assert.equal(initials('𝒜nn'), '𝒜');
});
