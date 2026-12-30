// Unit tests for the edit page test that the loader and the main script share (resources/js/page.js).
// Run: node tests/unit/page.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { editPageProps, inertiaPage } from '../../resources/js/page.js';

const edit = (props, component = 'entries/Edit') => ({ component, props: { elementType: 'craft\\elements\\Entry', canonicalId: 5, ...props } });

test('an edit page of an element with a canonical ID could have a room', () => {
    const page = edit({ draftId: 3 });
    assert.equal(editPageProps(page), page.props);
});

test('revisions, static and read-only pages, pages without a canonical ID, and entries out of the scope cannot', () => {
    assert.equal(editPageProps(edit({ revisionId: 9 })), null, 'a revision');
    assert.equal(editPageProps(edit({ isStatic: true })), null, 'a static page');
    assert.equal(editPageProps(edit({ readOnly: true })), null, 'a read-only page');
    assert.equal(editPageProps(edit({ canonicalId: null })), null, 'no canonical ID (a new element)');
    assert.equal(editPageProps(edit({ elementType: null })), null, 'no element type');
    assert.equal(editPageProps(edit({}, 'entries/Index')), null, 'not an edit page');
    assert.equal(editPageProps(null), null);
    assert.equal(editPageProps({ component: 'users/Edit' }), null, 'no props');
    assert.equal(editPageProps(edit({ multiplayer: { inScope: false } })), null, 'an entry out of the scope');
    assert.ok(editPageProps(edit({ multiplayer: { inScope: true } })), 'an entry in the scope');
});

test('a read-only page could have a room when the user may watch', () => {
    assert.ok(editPageProps(edit({ readOnly: true, multiplayer: { inScope: true, watch: true } })), 'an entry');
    assert.ok(editPageProps(edit({ readOnly: true, multiplayer: { watch: true } }, 'assets/Edit')), 'an asset');
    assert.equal(editPageProps(edit({ readOnly: true, multiplayer: { inScope: false, watch: true } })), null, 'an entry out of the scope');
    assert.equal(editPageProps(edit({ revisionId: 9, readOnly: true, multiplayer: { watch: true } })), null, 'a revision');
});

test('the page comes from the history state, else from the app element', () => {
    const fromState = edit({});
    const fromApp = edit({ canonicalId: 8 });
    globalThis.history = { state: { page: fromState } };
    globalThis.document = { getElementById: (id) => (id === 'app' ? { dataset: { page: JSON.stringify(fromApp) } } : null) };
    assert.equal(inertiaPage(), fromState);
    globalThis.history = { state: null };
    assert.deepEqual(inertiaPage(), fromApp, 'before Inertia starts');
    globalThis.document = { getElementById: () => ({ dataset: { page: '{bad json' } }) };
    assert.equal(inertiaPage(), null, 'bad JSON');
    globalThis.document = { getElementById: () => null };
    assert.equal(inertiaPage(), null, 'no app element');
});
