// Unit tests for the paths of an outside change that a page names and loads (resources/js/outside.js).
// Run: node tests/unit/outside.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { outsidePaths } from '../../resources/js/outside.js';

const ENTRY = [['title'], ['slug'], ['postDate'], ['authorIds'], ['enabled'], ['fields', 'subtitle']];

test('the page takes only the paths that it has a control for', () => {
    const message = [['slug'], ['postDate'], ['typeId'], ['fields', 'subtitle'], ['fields', 'gone']];
    assert.deepEqual(outsidePaths(message, ENTRY), [['slug'], ['postDate'], ['fields', 'subtitle']]);
});

test('no path is left when the form has no control for the changed values', () => {
    // An asset form without the Alt field; a user form (no control has the path of the photo).
    assert.deepEqual(outsidePaths([['alt']], [['title']]), []);
    assert.deepEqual(outsidePaths([['photo']], [['username'], ['email']]), []);
    assert.deepEqual(outsidePaths([], ENTRY), []);
});

test('a control that the form binding does not have counts when the page has its box (a CKEditor field)', () => {
    const hasBox = (path) => path.join('.') === 'fields.richBody';
    assert.deepEqual(outsidePaths([['fields', 'richBody'], ['fields', 'other']], ENTRY, hasBox), [['fields', 'richBody']]);
});

test('a form with one site loads the status switch', () => {
    assert.deepEqual(outsidePaths([['enabled']], ENTRY), [['enabled']]);
    // The site switch of the message has no control there.
    assert.deepEqual(outsidePaths([['enabledForSite', '1'], ['enabled']], ENTRY), [['enabled']]);
});

test('a form with site switches loads each site switch, and never the switch of all sites', () => {
    const form = [...ENTRY, ['enabledForSite', '1'], ['enabledForSite', '2']];
    const sites = [['enabledForSite', '1'], ['enabledForSite', '2']];
    assert.deepEqual(outsidePaths([['enabledForSite', '2'], ['enabled']], form), sites, 'the status of one site changed');
    assert.deepEqual(outsidePaths([['enabled']], form), sites, 'the status of the element changed');
    assert.deepEqual(outsidePaths([['slug'], ['enabled']], form), [['slug'], ...sites]);
    // A field with the handle `enabled` is not the status.
    assert.deepEqual(outsidePaths([['fields', 'enabled']], [...form, ['fields', 'enabled']]), [['fields', 'enabled']]);
});

test('each path comes one time, and a value that is not a path is left out', () => {
    assert.deepEqual(outsidePaths([['slug'], ['slug'], 'slug', null, []], ENTRY), [['slug']]);
    assert.deepEqual(outsidePaths(null, ENTRY), []);
});
