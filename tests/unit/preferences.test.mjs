// Unit test of the user preferences (resources/js/preferences.js): a choice stays for its user,
// and without a choice or without local storage the default applies.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { preferenceOption, readPreference, writePreference } from '../../resources/js/preferences.js';

const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) };

test('a choice stays for its user only', () => {
    assert.equal(readPreference(1, 'carets', true), true, 'no choice: the default');
    writePreference(1, 'carets', false);
    assert.equal(readPreference(1, 'carets', true), false);
    assert.equal(readPreference(2, 'carets', true), true, 'another user keeps the default');
    writePreference(1, 'carets', true);
    assert.equal(readPreference(1, 'carets', false), true, 'a choice wins over the default');
});

test('without local storage, the default applies', () => {
    const saved = globalThis.localStorage;
    globalThis.localStorage = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
    try {
        writePreference(1, 'carets', false);
        assert.equal(readPreference(1, 'carets', true), true);
    } finally {
        globalThis.localStorage = saved;
    }
});

test('a menu option applies the stored choice at once, and stores and applies each change', () => {
    const applied = [];
    const option = preferenceOption(5, { name: 'carets', label: 'Show', fallback: true, apply: (on) => applied.push(on) });
    assert.deepEqual([option.checked, applied], [true, [true]], 'no choice: the admin default');
    option.onChange(false);
    assert.deepEqual(applied, [true, false]);
    const again = preferenceOption(5, { name: 'carets', label: 'Show', fallback: true, apply: (on) => applied.push(on) });
    assert.equal(again.checked, false, 'the choice stays after a reload');
});
