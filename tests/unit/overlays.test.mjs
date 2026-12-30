// Unit test for the scan filter (resources/js/overlays.js): a DOM change of the plugin's own drawing
// does not start a form scan, any other change does.
// Run: node tests/unit/overlays.test.mjs

import assert from 'node:assert/strict';
import { isOwnChange, needsScan } from '../../resources/js/overlays.js';

/** A fake element with classes and a parent. */
function element(classes = '', parent = null) {
    const names = classes.split(' ').filter(Boolean);
    const el = {
        nodeType: 1,
        parent,
        matches: (selector) => selector.split(',').some((s) => names.includes(s.trim().slice(1))),
        closest: (selector) => {
            for (let node = el; node; node = node.parent) if (node.matches(selector)) return node;
            return null;
        },
    };
    return el;
}
const text = (parent) => ({ nodeType: 3, parent });
const record = (target, added = [], removed = []) => ({ target, addedNodes: added, removedNodes: removed });

const body = element();
const pageLayer = element('mp-page-layer', body);
const mark = element('mp-field-mark', pageLayer);
const editorHost = element('ck-editor__main', body);
const editorLayer = element('mp-layer', editorHost);
const field = element('craft-field', body);

// The plugin's own drawing.
assert.ok(isOwnChange(record(pageLayer, [mark], [element('mp-field-mark')])), 'a redraw of the page layer');
assert.ok(isOwnChange(record(mark, [text(mark)])), 'a name tag in a mark');
assert.ok(isOwnChange(record(body, [element('mp-page-layer')])), 'a new page layer');
assert.ok(isOwnChange(record(body, [element('mp-mirror')])), 'the text measure adds its copy');
assert.ok(isOwnChange(record(body, [], [element('mp-mirror')])), 'and removes it');
assert.ok(isOwnChange(record(editorHost, [editorLayer])), 'a new caret layer in an editor');
assert.ok(isOwnChange(record(editorLayer, [element('mp-caret')], [element('mp-caret')])), 'a caret redraw');
assert.ok(isOwnChange(record(element('mp-bar__people', element('mp-bar', body)), [element('mp-bar__avatar')])), 'the presence bar');

assert.ok(isOwnChange(record(element('mp-notices', body), [element('mp-notice')])), 'a new notice');
assert.ok(isOwnChange(record(body, [element('mp-notices')])), 'the list of the notices');
assert.ok(isOwnChange(record(body, [element('mp-follow')], [])), 'the follow mode indicator');

// Other changes.
assert.ok(!isOwnChange(record(field, [element('matrix-block')])), 'a new Matrix block');
assert.ok(!isOwnChange(record(body, [element('slideout-container')])), 'a new slideout');
assert.ok(!isOwnChange(record(body, [element('mp-mirror'), element('slideout-container')])), 'own and other nodes together');
assert.ok(!isOwnChange(record(field, [text(field)])), 'a text node outside the overlays');
assert.ok(!isOwnChange(record(field)), 'a record with no nodes');

assert.equal(needsScan([record(pageLayer, [mark]), record(body, [element('mp-mirror')])]), false, 'only own changes: no scan');
assert.equal(needsScan([record(pageLayer, [mark]), record(field, [element('matrix-block')])]), true, 'one other change: scan');

console.log('overlays: all checks passed');
