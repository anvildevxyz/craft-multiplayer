// Unit test of the author colors of CKEditor fields (resources/js/editor-authors.js): the module stops
// listening to the editor of a field that closed (a slideout), so that the editor can go.
import assert from 'node:assert/strict';
import { test } from 'node:test';

globalThis.document = { addEventListener() {}, removeEventListener() {}, querySelector: () => null };
globalThis.window = {};
const { editorAuthors } = await import('../../resources/js/editor-authors.js');

/** A fake CKEditor with the view events that the module uses. */
function fakeEditor() {
    const listeners = new Set();
    return { listeners, editing: { view: { on: (name, fn) => listeners.add(fn), off: (name, fn) => listeners.delete(fn) } } };
}

test('the editor of a field that closed is no longer watched', () => {
    let render = null;
    const bindings = new Map();
    const session = {
        bindings,
        authorship: { nameOf: () => null, version: () => 0, observe: () => () => {} },
        awareness: { addRenderer: (fn) => (render = fn), removeRenderer() {}, scheduleRender() {} },
    };
    const authors = editorAuthors(session);
    const page = fakeEditor();
    const slideout = fakeEditor();
    // An editable without a parent has no layer: the render only watches its editor.
    bindings.set({ parentElement: null }, { editor: page, field: 'body' });
    const closed = { parentElement: null };
    bindings.set(closed, { editor: slideout, field: 'element:5|body' });
    render();
    assert.equal(page.listeners.size, 1);
    assert.equal(slideout.listeners.size, 1);
    bindings.delete(closed);
    render();
    assert.equal(slideout.listeners.size, 0, 'the closed editor has no listener');
    assert.equal(page.listeners.size, 1, 'the open editor keeps its listener');
    authors.destroy();
    assert.equal(page.listeners.size, 0);
});
