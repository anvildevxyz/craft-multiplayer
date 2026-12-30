// Comment anchors: the range of an anchor in a field's text (the same rules as the server's
// CommentAnchors::find()).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { anchorOf, CONTEXT, findAnchor, MAX_QUOTE, MAX_WORK } from '../../resources/js/comment-anchors.js';

const TEXT = 'The first sentence is short.\nThe second sentence is much too long. The end.';
const at = (text, quote) => ({ from: text.indexOf(quote), to: text.indexOf(quote) + quote.length });

test('anchorOf takes the quote and up to CONTEXT characters on each side', () => {
    const { from, to } = at(TEXT, 'much too long');
    const anchor = anchorOf(TEXT, from, to);
    assert.equal(anchor.quote, 'much too long');
    assert.equal(anchor.prefix, TEXT.slice(from - CONTEXT, from));
    assert.equal(anchor.suffix, '. The end.');
    assert.deepEqual(anchorOf('abc', 0, 1), { quote: 'a', prefix: '', suffix: 'bc' });
});

test('an exact match', () => {
    const { from, to } = at(TEXT, 'much too long');
    assert.deepEqual(findAnchor(anchorOf(TEXT, from, to), TEXT), { from, to });
});

test('a match after edits before the quote', () => {
    const anchor = anchorOf(TEXT, ...Object.values(at(TEXT, 'much too long')));
    const edited = `A new first line.\n${TEXT.replace('short', 'very short')}`;
    assert.deepEqual(findAnchor(anchor, edited), at(edited, 'much too long'));
});

test('an ambiguous quote: the context decides', () => {
    const text = 'A cat. And the black cat sleeps.';
    assert.deepEqual(findAnchor({ quote: 'cat', prefix: 'the black ', suffix: ' sleeps' }, text), { from: 21, to: 24 });
    assert.deepEqual(findAnchor({ quote: 'cat', prefix: 'A ', suffix: '. And' }, text), { from: 2, to: 5 });
});

test('a small change in the quote: the text between the context', () => {
    const anchor = { quote: 'grey cat', prefix: 'the ', suffix: ' sleeps' };
    assert.deepEqual(findAnchor(anchor, 'Now the gray cat sleeps.'), { from: 8, to: 16 });
    // Too different: orphaned.
    assert.equal(findAnchor(anchor, 'Now the dog that barks all night sleeps.'), null);
});

test('orphaned when the text is gone', () => {
    const anchor = anchorOf(TEXT, ...Object.values(at(TEXT, 'much too long')));
    assert.equal(findAnchor(anchor, 'The first sentence is short.'), null);
    assert.equal(findAnchor({ quote: '' }, TEXT), null);
});

test('a quote at the start or the end of the text, which has no context on that side', () => {
    assert.deepEqual(findAnchor({ quote: 'Hello wrld', prefix: '', suffix: ' and more' }, 'Hello world and more'), { from: 0, to: 11 });
    assert.deepEqual(findAnchor({ quote: 'the ending', prefix: 'This is ', suffix: '' }, 'This is the end'), { from: 8, to: 15 });
});

test('a context does not cut a surrogate pair: the server can read its JSON', () => {
    const text = `x🚀${'a'.repeat(CONTEXT - 1)}QUOTE${'b'.repeat(CONTEXT - 1)}🚀y`;
    const from = text.indexOf('QUOTE');
    const { prefix, suffix } = anchorOf(text, from, from + 5);
    assert.equal(prefix, 'a'.repeat(CONTEXT - 1));
    assert.equal(suffix, 'b'.repeat(CONTEXT - 1));
});

test('a changed quote costs little time when the context is very often in the text', () => {
    const start = performance.now();
    const anchor = { quote: 'b'.repeat(MAX_QUOTE), prefix: 'a'.repeat(16), suffix: 'a'.repeat(16) };
    assert.equal(findAnchor(anchor, 'a'.repeat(20000)), null);
    assert.ok(performance.now() - start < 500);
});

test('a short quote whose sentence was deleted is orphaned: the same word in other text is not the comment', () => {
    const text = 'The cat is black. The dog was loud. The end is near.';
    const from = text.indexOf('was');
    const anchor = anchorOf(text, from, from + 3);
    assert.deepEqual(findAnchor(anchor, text), { from, to: from + 3 });
    const is = anchorOf(text, 8, 10);
    assert.equal(is.quote, 'is');
    // A member deletes the first sentence: the other "is" has only the spaces of the context.
    const edited = text.replace('The cat is black. ', '');
    assert.equal(findAnchor(is, edited), null);
    // One side of the context is enough: the text after the quote changed.
    assert.deepEqual(findAnchor(is, 'The cat is white. The end is near.'), { from: 8, to: 10 });
    // A short quote at the start of the text has only a suffix.
    assert.deepEqual(findAnchor({ quote: 'Hi', prefix: '', suffix: ' all' }, 'Hi all, hi you'), { from: 0, to: 2 });
    assert.equal(findAnchor({ quote: 'Hi', prefix: '', suffix: ' all' }, 'Hi you'), null);
    // An anchor with less context than the rule asks for needs all of it.
    assert.deepEqual(findAnchor({ quote: 'b', prefix: 'a', suffix: 'c' }, 'abc'), { from: 1, to: 2 });
    assert.equal(findAnchor({ quote: 'b', prefix: 'a', suffix: 'c' }, 'xbc'), null);
    // An anchor without context (a field of only the quote) still takes the exact quote.
    assert.deepEqual(findAnchor({ quote: 'is', prefix: '', suffix: '' }, 'It is.'), { from: 3, to: 5 });
    // A long quote is its own proof.
    const long = 'a sentence of some length';
    assert.deepEqual(findAnchor({ quote: long, prefix: 'Before: ', suffix: ' and after' }, `New text. Here is ${long}.`), { from: 18, to: 18 + long.length });
});

test('the search for a changed quote stops after MAX_WORK steps, and tells its steps', () => {
    // A long quote that changed, in a text that has its context 20 times.
    const quote = 'q'.repeat(MAX_QUOTE);
    const anchor = { quote, prefix: 'the prefix of it:', suffix: ':the suffix of it' };
    const place = `${anchor.prefix}${'q'.repeat(MAX_QUOTE - 400)}${'r'.repeat(400)}${anchor.suffix}`;
    const text = Array.from({ length: 20 }, () => place).join(' ');
    const spent = { work: 0 };
    // The places are equal: the last one that the search compared wins.
    const fourth = 3 * (place.length + 1) + anchor.prefix.length;
    assert.deepEqual(findAnchor(anchor, text, spent), { from: fourth, to: fourth + MAX_QUOTE });
    assert.equal(spent.work, 4 * MAX_QUOTE * MAX_QUOTE, 'four places of a million steps each, not twenty');
    assert.ok(spent.work <= MAX_WORK);
    // An exact quote, and a context that is not in the text, cost no steps.
    findAnchor(anchor, `x${quote}y`, spent);
    findAnchor(anchor, 'Other text.', spent);
    assert.equal(spent.work, 4 * MAX_QUOTE * MAX_QUOTE);
    // The first place is compared also when it alone is more than the limit allows later.
    const one = { work: 0 };
    const big = { ...anchor, quote: 'q'.repeat(3000) };
    findAnchor(big, `${anchor.prefix}${'q'.repeat(2500)}${'r'.repeat(500)}${anchor.suffix}`, one);
    assert.equal(one.work, 3000 * 3000);
    assert.ok(one.work > MAX_WORK);
});
