// The author view (resources/js/author-view.js): the note that tells a screen reader who wrote
// which text of a field.
import assert from 'node:assert/strict';
import { test } from 'node:test';

const notes = [];
const element = () => {
    const attrs = {};
    return {
        style: { setProperty() {} },
        dataset: {},
        setAttribute: (name, value) => (attrs[name] = value),
        getAttribute: (name) => attrs[name] ?? null,
        removeAttribute: (name) => delete attrs[name],
        remove() {},
    };
};
globalThis.window = {};
globalThis.history = { state: null };
globalThis.document = { createElement: element, body: { append: (note) => notes.push(note) }, addEventListener() {}, removeEventListener() {} };
const { createAuthorView, NOTE_PARTS } = await import('../../resources/js/author-view.js');

test('the note of a field names each author and their text', () => {
    const view = createAuthorView((userId) => ({ 1: 'Ann Lee' })[userId] ?? null);
    const field = element();
    view.begin();
    view.show('title', field, [], [{ text: 'New title', userId: '1' }, { text: ' and more', userId: '2' }]);
    view.end();
    const note = notes.at(-1);
    assert.equal(field.getAttribute('aria-describedby'), note.id);
    assert.equal(note.textContent, 'Ann Lee wrote “New title”. Someone wrote “ and more”.');
    view.destroy();
    assert.equal(field.getAttribute('aria-describedby'), null);
});

test('the note of a field with many parts has a limit, and tells how many parts it leaves out', () => {
    const view = createAuthorView(() => 'Ann');
    const field = element();
    const parts = Array.from({ length: NOTE_PARTS + 30 }, (_, i) => ({ text: `part ${i}`, userId: '1' }));
    view.begin();
    view.show('body', field, [], parts);
    view.end();
    const sentences = notes.at(-1).textContent.split('. ');
    assert.equal(sentences.length, NOTE_PARTS + 1);
    assert.equal(sentences.at(-1), 'And 30 more parts.');
    view.destroy();
});
