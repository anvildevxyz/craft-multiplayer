// Anchored comments: the text of a CKEditor model, as the anchors read it. The live range of a
// highlight: it follows the edits of another member.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { linkDocs } from './form-harness.mjs';

globalThis.document ??= { addEventListener() {}, removeEventListener() {} };
const { editorText, fromLive, markerSlot, toLive } = await import('../../resources/js/comments.js');

// A small model: elements with children, text nodes with data, a schema that allows text in some.
const text = (data) => ({ data, is: (type) => type === '$text' });
const element = (name, children = []) => ({ name, getChildren: () => children, is: (type) => type === 'element' });
const editor = (root, textBlocks = ['paragraph', 'heading2']) => ({
    model: { schema: { checkChild: (el) => textBlocks.includes(el.name) }, document: { getRoot: () => root } },
});

test('the text of the blocks that are not empty, joined by a new line, with their starts', () => {
    const first = element('paragraph', [text('One '), element('softBreak'), text('two')]);
    const quoted = element('paragraph', [text('Three'), element('imageInline')]);
    const root = element('$root', [element('heading2', [text('Title')]), first, element('paragraph'), element('blockQuote', [quoted])]);
    const { text: value, blocks } = editorText(editor(root));
    assert.equal(value, 'Title\nOne \ntwo\nThree\ufffc');
    assert.deepEqual(blocks.map(({ start, length }) => [start, length]), [[0, 5], [6, 8], [15, 6]]);
    assert.equal(blocks[1].block, first);
    assert.equal(blocks[2].block, quoted);
});

// A binding of one Y.Text, with the API of binding.js: positions are { offset }.
function textBinding(doc) {
    const ytext = doc.getText('t');
    const position = (offset) => ({ offset, isBefore: (other) => offset < other.offset });
    return {
        ytext,
        position,
        toRelative: (p, assoc = 0) => Y.createRelativePositionFromTypeIndex(ytext, p.offset, assoc),
        isDeleted: (relative) => Boolean(relative?.item && Y.getItem(doc.store, relative.item).deleted),
        fromRelative: (relative) => {
            const absolute = Y.createAbsolutePositionFromRelativePosition(relative, doc);
            return absolute ? position(absolute.index) : null;
        },
    };
}

/** Two members' documents that send their updates to each other, and a live range on "black cat". */
function blackCat() {
    const docs = [new Y.Doc(), new Y.Doc()];
    linkDocs(...docs);
    const [a, b] = docs.map(textBinding);
    a.ytext.insert(0, 'The black cat sleeps.');
    return { a, b, live: toLive(a, a.position(4), a.position(13)) };
}

const textOfLive = (binding, live) => {
    const range = fromLive(binding, live);
    return range && binding.ytext.toString().slice(range.start.offset, range.end.offset);
};

test('the live range stays on the same words when another member edits before them', () => {
    const { a, b, live } = blackCat();
    assert.equal(textOfLive(a, live), 'black cat');

    b.ytext.insert(0, 'Now ');
    b.ytext.delete(4, 4);
    assert.equal(a.ytext.toString(), 'Now black cat sleeps.');
    assert.equal(textOfLive(a, live), 'black cat');
});

test('the live range changes with an edit in it, and does not grow at its ends', () => {
    const { a, b, live } = blackCat();

    b.ytext.insert(9, ' fat');
    assert.equal(textOfLive(a, live), 'black fat cat');
    b.ytext.insert(17, '!');
    b.ytext.insert(4, '>');
    assert.equal(textOfLive(a, live), 'black fat cat');
});

test('the live range is gone when its text is gone', () => {
    const { a, b, live } = blackCat();

    b.ytext.delete(4, 9);
    assert.equal(fromLive(a, live), null);
});

test('the live range is gone when a character at its ends is replaced: the quote finds the text then', () => {
    const { a, b, live } = blackCat();

    b.ytext.delete(10, 3);
    b.ytext.insert(10, 'dog');
    assert.equal(a.ytext.toString(), 'The black dog sleeps.');
    assert.equal(fromLive(a, live), null);

    const other = blackCat();
    other.b.ytext.delete(4, 5);
    other.b.ytext.insert(4, 'white');
    assert.equal(fromLive(other.a, other.live), null);
});

test('markers on one line stand side by side; a marker on another line starts at the margin again', () => {
    const tops = [];
    assert.deepEqual([markerSlot(tops, 10), markerSlot(tops, 14), markerSlot(tops, 60), markerSlot(tops, 10)], [0, 1, 0, 2]);
});
