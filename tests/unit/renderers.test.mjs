// Unit test for boxOf() in renderers.js: a control key from a member's awareness state goes into
// the selector as a text, never as a part of the selector.
// Run: node tests/unit/renderers.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';
import './css-escape.mjs';
import { boxOf } from '../../resources/js/renderers.js';

/** A scope whose root records the selectors, and finds `found` for each. */
function scopeWith(found = []) {
    const selectors = [];
    const root = {
        querySelectorAll(selector) {
            selectors.push(selector);
            return found;
        },
    };
    return { scope: { id: 'page', root: () => root, contains: (el) => el.inScope === true }, selectors };
}

test('boxOf() escapes the control key in its selector', () => {
    for (const key of ['["fields","subtitle"]', "'", "x'],craft-field,[x='", 'a"]b', '\\']) {
        const { scope, selectors } = scopeWith();
        assert.equal(boxOf(scope, key), null);
        assert.deepEqual(selectors, [`[data-ui-control-path="${CSS.escape(key)}"]`], key);
    }
});

test('boxOf() gives the first box of the scope', () => {
    const [outside, inside] = [{ inScope: false }, { inScope: true }];
    const { scope } = scopeWith([outside, inside]);
    assert.equal(boxOf(scope, '["title"]'), inside);
});
