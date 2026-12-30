// Unit test for the presence of the form binding (resources/js/form-presence.js): the caret that a
// member's page publishes for a text input. Run: node tests/unit/form-presence.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as Y from 'yjs';
import { installDom, fakeRenderer, fakeSession } from './form-harness.mjs';

const dom = installDom();
const listeners = new Map();
document.addEventListener = (type, fn) => listeners.set(type, [...(listeners.get(type) ?? []), fn]);
const { bindForm } = await import('../../resources/js/fields.js');

const KEY = JSON.stringify(['fields', 'email']);

/** A form with one text control, and the state that its page publishes at a focus of `input`. */
function focus(input) {
    const renderer = fakeRenderer({ fields: { email: 'a@b.ch' } }, [{ path: ['fields', 'email'], component: 'craft:text', writable: true }]);
    const session = fakeSession({ leader: true, seed: true });
    const published = [];
    session.awareness.setLocal = (state) => published.push(state);
    dom.useApp([renderer]);
    listeners.clear();
    const form = bindForm(session, { origin: {} });
    form.start();
    const box = { dataset: { uiControlPath: KEY }, closest: () => null };
    const target = { value: 'a@b.ch', matches: () => true, closest: (selector) => (selector === '[data-ui-control-path]' ? box : null), ...input };
    for (const fn of listeners.get('focusin')) fn({ target });
    form.destroy();
    return { state: published.at(-1), ytext: session.doc.getMap('form-text').get(KEY), doc: session.doc };
}

const indexOf = (encoded, doc) => Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(Buffer.from(encoded, 'base64')), doc).index;

test('a text input publishes its caret', () => {
    const { state, doc } = focus({ selectionStart: 2, selectionEnd: 4, selectionDirection: 'forward' });
    assert.equal(state.p, KEY);
    assert.equal(indexOf(state.a, doc), 2);
    assert.equal(indexOf(state.h, doc), 4);
});

// An email input has no selection (selectionStart is null). Yjs would make the start of the text of it,
// and every other member would see the caret there.
test('an email input publishes its field, and no caret', () => {
    const { state } = focus({ selectionStart: null, selectionEnd: null, selectionDirection: null });
    assert.equal(state.p, KEY);
    assert.equal(state.a, undefined);
    assert.equal(state.h, undefined);
});

// The page layer is fixed and above the page header: a ring or a name tag that goes out of the content
// pane would draw over the breadcrumb bar.
test('a field mark is cut at the top and the bottom of the pane that scrolls its field', async () => {
    const { markClip } = await import('../../resources/js/form-presence.js');
    const view = { top: 100, bottom: 700 };
    // In the middle of the pane: the name tags (16 px above) and the ring (6 px around) show in full.
    assert.equal(markClip({ top: 300, bottom: 400 }, view), 'inset(-16px -6px -6px -6px)');
    // The field is scrolled partly out of the top (its box is cut at the pane's top): no tag and no
    // top of the ring over the header. The same at the bottom.
    assert.equal(markClip({ top: 100, bottom: 180 }, view), 'inset(0px -6px -6px -6px)');
    assert.equal(markClip({ top: 650, bottom: 700 }, view), 'inset(-16px -6px 0px -6px)');
    // Less room than the tag is high: only the part in the pane shows.
    assert.equal(markClip({ top: 110, bottom: 697 }, view), 'inset(-10px -6px -3px -6px)');
});
