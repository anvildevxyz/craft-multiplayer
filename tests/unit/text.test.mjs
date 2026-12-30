// Unit test for the text sync helpers of the form binding (resources/js/form-text.js): the single edit
// between two strings, and the move of a caret through a remote Y.Text change.
// Run: node tests/unit/text.test.mjs

import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { diff, rebaseEdit, transform } from '../../resources/js/form-text.js';

{
    const apply = (a, { index, remove, insert }) => a.slice(0, index) + insert + a.slice(index + remove);
    const check = (a, b, expected) => {
        const edit = diff(a, b);
        assert.equal(apply(a, edit), b, `diff ${JSON.stringify(a)} → ${JSON.stringify(b)}`);
        if (expected) assert.deepEqual(edit, expected, `diff ${JSON.stringify(a)} → ${JSON.stringify(b)}`);
        return edit;
    };
    check('abc', 'abc', { index: 3, remove: 0, insert: '' });
    check('', '', { index: 0, remove: 0, insert: '' });
    check('', 'abc', { index: 0, remove: 0, insert: 'abc' });
    check('abc', '', { index: 0, remove: 3, insert: '' });
    check('abc', 'abXc', { index: 2, remove: 0, insert: 'X' });
    check('abc', 'Xabc', { index: 0, remove: 0, insert: 'X' });
    check('abc', 'abcX', { index: 3, remove: 0, insert: 'X' });
    check('abcd', 'ad', { index: 1, remove: 2, insert: '' });
    check('abcd', 'aXYd', { index: 1, remove: 2, insert: 'XY' });
    // Repeated characters: the common start is taken first, and the end does not overlap it.
    check('aaa', 'aaaa', { index: 3, remove: 0, insert: 'a' });
    check('aaaa', 'aaa', { index: 3, remove: 1, insert: '' });
    check('abab', 'ab', { index: 2, remove: 2, insert: '' });
    // The caret after the user's edit tells where the edit was: it ends at the caret.
    const at = (a, b, caret, expected) => {
        const edit = diff(a, b, caret);
        assert.equal(apply(a, edit), b, `diff ${JSON.stringify(a)} → ${JSON.stringify(b)} at ${caret}`);
        assert.deepEqual(edit, expected, `diff ${JSON.stringify(a)} → ${JSON.stringify(b)} at ${caret}`);
    };
    at('B: from A', 'B:  from A', 3, { index: 2, remove: 0, insert: ' ' });
    at('aaa', 'aaaa', 1, { index: 0, remove: 0, insert: 'a' });
    at('aaa', 'aaaa', 4, { index: 3, remove: 0, insert: 'a' });
    // Backspace after the first "a" of "xaab", and after the second.
    at('xaab', 'xab', 1, { index: 1, remove: 1, insert: '' });
    at('xaab', 'xab', 2, { index: 2, remove: 1, insert: '' });
    at('abcd', 'aXYd', 3, { index: 1, remove: 2, insert: 'XY' });
    // A caret that does not fit the edit still gives a correct edit.
    at('abc', 'abXc', 0, { index: 2, remove: 0, insert: 'X' });
    at('abc', 'abcX', 1, { index: 3, remove: 0, insert: 'X' });
    // An edit never cuts a pair of UTF-16 surrogates (an emoji): Yjs writes U+FFFD for half of one.
    const half = (text, at) => at > 0 && at < text.length && /[\udc00-\udfff]/.test(text[at]);
    for (const [a, b, caret] of [['x\u{1F600}', 'x\u{1F603}\u{1F600}', null], ['\u{1F600}', '\u{1F603}', null], ['\u{1F600}a', '\u{1F603}a', 1], ['a\u{1F600}', 'a\u{1F600}\u{1F603}', 5],
        // Emoji that share the second unit: the common end, and a start that the caret moved.
        ['\u{1F600}', '\u{1FA00}', null], ['\u{1F600}', '\u{1F600}\u{1FA00}', 0]]) {
        const edit = diff(a, b, caret);
        assert.equal(apply(a, edit), b, `diff ${JSON.stringify(a)} → ${JSON.stringify(b)}`);
        assert.ok(!half(a, edit.index) && !half(a, edit.index + edit.remove), `whole pairs: ${JSON.stringify(a)} → ${JSON.stringify(b)}: ${JSON.stringify(edit)}`);
        const doc = new Y.Doc();
        doc.getText('t').insert(0, a);
        if (edit.remove) doc.getText('t').delete(edit.index, edit.remove);
        if (edit.insert) doc.getText('t').insert(edit.index, edit.insert);
        const copy = new Y.Doc();
        Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
        assert.equal(copy.getText('t').toString(), b, `the other member gets the same text: ${JSON.stringify(b)}`);
    }
    // The edit is not larger than it must be: an emoji next to it that did not change stays.
    check('x\u{1F600}\u{1F600}', 'x\u{1F600}\u{1F603}\u{1F600}', { index: 3, remove: 0, insert: '\u{1F603}' });
    check('\u{1F600}\u{1F603}\u{1F600}', '\u{1F600}\u{1F600}', { index: 2, remove: 2, insert: '' });
    // The edit is the smallest: no common start or end is in it.
    let seed = 11;
    const random = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const text = (n) => Array.from({ length: n }, () => 'abc'[Math.floor(random() * 3)]).join('');
    for (let run = 0; run < 500; run++) {
        const a = text(Math.floor(random() * 8));
        const b = text(Math.floor(random() * 8));
        const { index, remove, insert } = check(a, b);
        for (let caret = 0; caret <= b.length; caret++) {
            const edit = diff(a, b, caret);
            assert.equal(apply(a, edit), b, `diff ${a} → ${b} at ${caret}`);
            assert.equal(edit.remove + edit.insert.length, remove + insert.length, `the smallest edit: ${a} → ${b} at ${caret}`);
        }
        if (remove && insert) {
            assert.notEqual(a[index], insert[0], `no common start: ${a} → ${b}`);
            assert.notEqual(a[index + remove - 1], insert.at(-1), `no common end: ${a} → ${b}`);
        }
        let prefix = 0;
        while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
        assert.equal(index, prefix, `the edit starts after the common start: ${a} → ${b}`);
        const suffix = commonEnd(a.slice(prefix), b.slice(prefix));
        assert.equal(remove, a.length - prefix - suffix, `smallest remove: ${a} → ${b}`);
        assert.equal(insert.length, b.length - prefix - suffix, `smallest insert: ${a} → ${b}`);
    }
}

function commonEnd(a, b) {
    let n = 0;
    while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
    return n;
}

// "abcdef", caret at 2, one delta with two inserts.
assert.equal(transform(2, [{ insert: 'XY' }, { retain: 2 }, { insert: 'Z' }]), 5);
// An insert at the caret pushes it to the right; a delete before it pulls it to the left.
assert.equal(transform(2, [{ retain: 2 }, { insert: 'X' }]), 3);
assert.equal(transform(2, [{ retain: 3 }, { insert: 'X' }]), 2);
assert.equal(transform(2, [{ delete: 1 }]), 1);
assert.equal(transform(2, [{ retain: 1 }, { delete: 3 }]), 1);
assert.equal(transform(0, []), 0);
// With `stay`, an insert at the index does not push it.
assert.equal(transform(2, [{ retain: 2 }, { insert: 'X' }], true), 2);
assert.equal(transform(2, [{ retain: 1 }, { insert: 'X' }], true), 3);

// The user's edit during an IME composition, put into the text that has the others' changes.
{
    const text = (...args) => rebaseEdit(...args).text;
    assert.equal(text('foo', 'fooあ', 'Hello foo'), 'Hello fooあ', 'a remote insert before the edit stays');
    assert.equal(text('foo bar', 'foあo bar', 'foo bar!', 3), 'foあo bar!', 'a remote insert after the edit stays');
    assert.equal(text('abc', 'axc', 'abZc'), 'axZc', 'a remote insert after the replaced text stays');
    assert.equal(text('abc', 'axc', 'Zabc'), 'Zaxc');
    assert.equal(text('abc', 'abcあ', 'ab'), 'abあ', 'a remote delete before the edit');
    assert.equal(text('abc', 'abc', 'abZc'), 'abZc', 'no own edit: the remote text');
    // With the real deltas, changes at two places on both sides of the edit.
    const both = [[{ insert: 'X' }], [{ retain: 6 }, { insert: 'Y' }]];
    assert.deepEqual(rebaseEdit('abcde', 'abあcde', 'XabcdeY', 3, both), { text: 'XabあcdeY', caret: 4 });
    assert.deepEqual(rebaseEdit('aa', 'aあa', 'aaa', 2, [[{ insert: 'a' }]]), { text: 'aaあa', caret: 3 }, 'repeated characters');
}

/**
 * Random changes in one transaction, or in several transactions that are merged into one update (as
 * the transport does with a batch). For each caret index, transform must give the same index as a
 * Yjs relative position made before the change.
 */
{
    let seed = 5;
    const random = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const pick = (n) => Math.floor(random() * n);
    const word = () => 'xyz'.slice(0, 1 + pick(3));
    const edit = (ytext) => {
        const length = ytext.length;
        const action = random();
        if (action < 0.4 || !length) ytext.insert(pick(length + 1), word());
        else if (action < 0.7) {
            const at = pick(length);
            ytext.delete(at, 1 + pick(Math.min(3, length - at)));
        } else {
            const at = pick(length);
            ytext.delete(at, 1 + pick(Math.min(3, length - at)));
            ytext.insert(at, word());
        }
    };
    for (let run = 0; run < 500; run++) {
        const local = new Y.Doc();
        local.clientID = 1;
        const ltext = local.getText('t');
        ltext.insert(0, 'abcdefghij'.slice(0, 1 + pick(10)));
        const remote = new Y.Doc();
        remote.clientID = 2;
        Y.applyUpdate(remote, Y.encodeStateAsUpdate(local));
        const rtext = remote.getText('t');

        const updates = [];
        remote.on('update', (update) => updates.push(update));
        const merged = random() < 0.5;
        const steps = 2 + pick(4);
        if (merged) for (let i = 0; i < steps; i++) remote.transact(() => edit(rtext));
        else remote.transact(() => { for (let i = 0; i < steps; i++) edit(rtext); });

        const before = ltext.toString();
        const positions = Array.from({ length: before.length + 1 }, (_, index) => Y.createRelativePositionFromTypeIndex(ltext, index));
        let delta = null;
        const observer = (event) => (delta = event.delta);
        ltext.observe(observer);
        Y.applyUpdate(local, Y.mergeUpdates(updates));
        ltext.unobserve(observer);
        assert.equal(ltext.toString(), rtext.toString());
        assert.ok(delta, `run ${run}: a delta`);
        for (let index = 0; index <= before.length; index++) {
            const expected = Y.createAbsolutePositionFromRelativePosition(positions[index], local).index;
            assert.equal(transform(index, delta), expected, `run ${run}: ${before} → ${ltext.toString()}, caret ${index}, delta ${JSON.stringify(delta)}`);
        }
    }
}

console.log('text: all checks passed');
