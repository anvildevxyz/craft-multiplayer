// The Authorship interface: the author ranges of a text, with concurrent edits, undo copies
// and moved text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { authorRanges, createAuthorship, NO_AUTHOR } from '../../resources/js/authorship.js';
import { linkDocs } from './form-harness.mjs';

// form-text.js listens on the document for IME compositions.
globalThis.document ??= { addEventListener() {}, removeEventListener() {} };
const { textKind } = await import('../../resources/js/form-text.js');

const KEY = JSON.stringify(['title']);
const STORED = Symbol('stored');
const USER_EDITS = Symbol('user edits');

/** A member's tab: its doc and authorship. `states` are the awareness states that the server confirmed. */
function tab(userId, { ownClients = [] } = {}) {
    const doc = new Y.Doc();
    const states = new Map();
    const text = () => doc.getMap('form-text').get(KEY);
    const authorship = createAuthorship({
        doc,
        user: { id: userId, name: `User ${userId}` },
        remote: () => states,
        textOf: (key) => (key === 'title' ? text() : null),
        isStored: (origin) => origin === STORED,
        ownClients,
    });
    return { doc, authorship, states, text, ranges: () => authorship.ranges('title') };
}

/** The viewer's awareness has the server-set user of each other tab. */
function confirm(viewer, ...others) {
    for (const [other, userId] of others) viewer.states.set(other.doc.clientID, { user: { id: String(userId), name: `User ${userId}` } });
}

/** The entry writes of unauthored() come in a microtask. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const parts = (ytext, ranges) => ranges.map(({ from, to, userId }) => [ytext.toString().slice(from, to), userId]);

test('the seed has no author; what members type has theirs', async () => {
    const a = tab(1);
    const b = tab(2);
    linkDocs(a.doc, b.doc);
    a.authorship.unauthored(() => a.doc.getMap('form-text').set(KEY, new Y.Text('Hello')));
    await tick();
    a.text().insert(5, ' Ann');
    b.text().insert(0, 'Bo: ');
    confirm(a, [b, 2]);
    confirm(b, [a, 1]);
    for (const viewer of [a, b]) {
        assert.equal(viewer.text().toString(), 'Bo: Hello Ann');
        assert.deepEqual(parts(viewer.text(), viewer.ranges()), [['Bo: ', '2'], [' Ann', '1']]);
    }
});

test('concurrent inserts and deletes: the ranges follow the text', async () => {
    const a = tab(1);
    const b = tab(2);
    const link = linkDocs(a.doc, b.doc);
    a.authorship.unauthored(() => a.doc.getMap('form-text').set(KEY, new Y.Text('0123456789')));
    await tick();
    confirm(a, [b, 2]);
    confirm(b, [a, 1]);
    // At the same time: A types in the middle and deletes; B deletes across A's place and types.
    link.pause();
    a.text().insert(5, 'aaa');
    a.text().delete(0, 2);
    b.text().delete(3, 4);
    b.text().insert(3, 'bb');
    b.text().insert(b.text().length, 'B');
    link.flush();
    assert.equal(a.text().toString(), b.text().toString());
    const ranges = a.ranges();
    assert.deepEqual(ranges, b.ranges());
    for (const [part, userId] of parts(a.text(), ranges)) assert.match(part, userId === '1' ? /^a+$/ : /^(bb|B)$/);
    assert.equal(parts(a.text(), ranges).map(([part]) => part).join(''), 'aaabbB');
    // A deletes some of B's text: the rest keeps its author.
    a.text().delete(a.text().toString().indexOf('bb'), 1);
    assert.deepEqual(parts(b.text(), b.ranges()).filter(([, u]) => u === '2').map(([p]) => p), ['b', 'B']);
});

test('stored content later in the session has no author, also in the middle of typing', async () => {
    const a = tab(1);
    a.doc.getMap('form-text').set(KEY, new Y.Text(''));
    a.text().insert(0, 'typed');
    a.authorship.unauthored(() => a.text().insert(5, ' stored'));
    a.text().insert(a.text().length, ' more');
    // A transaction with a stored origin (the CKEditor binding's own writes) has no author either.
    a.doc.transact(() => a.text().insert(a.text().length, ' fix'), STORED);
    a.text().insert(a.text().length, '!');
    await tick();
    assert.deepEqual(parts(a.text(), a.ranges()), [['typed', '1'], [' more', '1'], ['!', '1']]);
    // The other members get the same ranges.
    const b = tab(2);
    linkDocs(a.doc, b.doc);
    confirm(b, [a, 1]);
    assert.deepEqual(parts(b.text(), b.ranges()), [['typed', '1'], [' more', '1'], ['!', '1']]);
});

test('an entry that claims another user does not count', () => {
    const a = tab(1);
    const b = tab(2);
    const c = tab(3);
    linkDocs(a.doc, b.doc, c.doc);
    a.doc.getMap('form-text').set(KEY, new Y.Text(''));
    // B claims to be user 1; the server says that B's client is user 2.
    b.doc.getMap('authors').set(String(b.doc.clientID), { u: '1', x: [] });
    b.text().insert(0, 'fake');
    confirm(a, [b, 2]);
    assert.deepEqual(a.ranges(), []);
    // Without a confirmed user, a client's text has no author.
    c.text().insert(0, 'c');
    assert.deepEqual(a.ranges(), []);
});

test('a member who left keeps the colors of their text; the first confirmed user of a client stays', () => {
    const a = tab(1);
    const b = tab(2);
    linkDocs(a.doc, b.doc);
    a.doc.getMap('form-text').set(KEY, new Y.Text(''));
    b.text().insert(0, 'bo');
    confirm(a, [b, 2]);
    assert.deepEqual(parts(a.text(), a.ranges()), [['bo', '2']]);
    assert.equal(a.authorship.nameOf(2), 'User 2');
    a.states.delete(b.doc.clientID);
    assert.deepEqual(parts(a.text(), a.ranges()), [['bo', '2']]);
    // The legend of the colors lists the member who left too, after the page's own user.
    assert.deepEqual(a.authorship.people().map(({ id, name }) => [id, name]), [['1', a.authorship.nameOf(1)], ['2', 'User 2']]);
    // A later state that names another user for the same client does not change the author.
    a.states.set(b.doc.clientID, { user: { id: '9', name: 'Other' } });
    assert.deepEqual(parts(a.text(), a.ranges()), [['bo', '2']]);
    assert.equal(a.authorship.nameOf(9), null);
});

test('a member whose state comes after their text gets the color then', () => {
    const a = tab(1);
    const b = tab(2);
    linkDocs(a.doc, b.doc);
    a.doc.getMap('form-text').set(KEY, new Y.Text(''));
    b.text().insert(0, 'bo');
    assert.deepEqual(a.ranges(), []);
    confirm(a, [b, 2]);
    assert.deepEqual(parts(a.text(), a.ranges()), [['bo', '2']]);
});

test('an entry that is not a user and a list of clock pairs does not count, and breaks nothing', () => {
    const a = tab(1);
    const b = tab(2);
    linkDocs(a.doc, b.doc);
    a.doc.getMap('form-text').set(KEY, new Y.Text(''));
    b.text().insert(0, 'bo');
    confirm(a, [b, 2]);
    for (const x of [5, null, [[1]], [['a', 'b']], [[1, 2, 3]]]) {
        b.doc.getMap('authors').set(String(b.doc.clientID), { u: '2', x });
        assert.deepEqual(a.ranges(), [], JSON.stringify(x));
    }
    for (const m of [5, [[1, 2]], [[1, 2, 3, 'x']]]) {
        b.doc.getMap('authors').set(String(b.doc.clientID), { u: '2', x: [], m });
        assert.deepEqual(a.ranges(), [], JSON.stringify(m));
    }
});

test('the earlier tabs of this user in the room count as the user (a reload)', () => {
    const old = tab(1);
    old.doc.getMap('form-text').set(KEY, new Y.Text(''));
    old.text().insert(0, 'mine');
    const reloaded = tab(1, { ownClients: [old.doc.clientID] });
    const stranger = tab(1);
    linkDocs(old.doc, reloaded.doc, stranger.doc);
    assert.deepEqual(parts(reloaded.text(), reloaded.ranges()), [['mine', '1']]);
    // Another page of the same user without the earlier tab in its list does not know it.
    assert.deepEqual(stranger.ranges(), []);
});

test('typing in a field that the room lacks: the earlier value has no author, the change has', async () => {
    const a = tab(1);
    const origin = { source: 'test' };
    const ctx = { doc: a.doc, texts: a.doc.getMap('form-text'), controls: new Map(), last: new Map(), scope: {}, origin, mayWrite: () => true, unauthored: a.authorship.unauthored };
    const text = textKind(ctx);
    // The field was not filled into the room: the binding knows its stored value.
    ctx.last.set(KEY, 'Old title');
    text.push(KEY, 'Old title!');
    await tick();
    assert.equal(a.text().toString(), 'Old title!');
    assert.deepEqual(parts(a.text(), a.ranges()), [['!', '1']]);
    // A new field without a value before: all the typed text is the user's.
    const other = JSON.stringify(['fields', 'subtitle']);
    text.push(other, 'typed');
    assert.deepEqual(a.authorship.rangesOf(ctx.texts.get(other)), [{ from: 0, to: 5, userId: '1' }]);
    text.destroy();
});

test('an undo or a redo of another member\'s deleted text gives it back as that member\'s', async () => {
    const a = tab(1);
    const b = tab(2);
    linkDocs(a.doc, b.doc);
    a.doc.getMap('form-text').set(KEY, new Y.Text(''));
    a.text().insert(0, 'Ann ');
    b.text().insert(4, 'Bo');
    confirm(a, [b, 2]);
    confirm(b, [a, 1]);
    const undo = new Y.UndoManager(b.text(), { trackedOrigins: new Set([USER_EDITS]) });
    b.authorship.trackUndo(undo);
    // B deletes A's word, and undoes it: Yjs writes a copy with B's client ID.
    b.doc.transact(() => b.text().delete(0, 4), USER_EDITS);
    undo.undo();
    await tick();
    assert.equal(b.text().toString(), 'Ann Bo');
    for (const viewer of [a, b]) assert.deepEqual(parts(viewer.text(), viewer.ranges()), [['Ann ', '1'], ['Bo', '2']]);
    // A redo deletes it again, an undo gives the copy of the copy back: still A's.
    undo.redo();
    undo.undo();
    await tick();
    for (const viewer of [a, b]) assert.deepEqual(parts(viewer.text(), viewer.ranges()), [['Ann ', '1'], ['Bo', '2']]);
    undo.destroy();
});

test('moved text keeps its author: a NO_AUTHOR transaction writes copies, and the rest has no author', async () => {
    const a = tab(1);
    const b = tab(2);
    linkDocs(a.doc, b.doc);
    const second = () => a.doc.getMap('form-text').get('second');
    a.doc.getMap('form-text').set(KEY, new Y.Text(''));
    a.text().insert(0, 'Ann wrote this');
    b.text().insert(14, ', Bo too');
    confirm(a, [b, 2]);
    confirm(b, [a, 1]);
    // B moves the text to another Y.Text (a split: Yjs cannot move text), with a new marker: no author.
    b.doc.transact((transaction) => {
        transaction.meta.set(NO_AUTHOR, true);
        const moved = b.text().toString();
        b.doc.getMap('form-text').set('second', new Y.Text(`${moved}*`));
        b.text().delete(0, moved.length);
    });
    await tick();
    for (const viewer of [a, b]) {
        const ytext = viewer.doc.getMap('form-text').get('second');
        assert.deepEqual(parts(ytext, viewer.authorship.rangesOf(ytext)), [['Ann wrote this', '1'], [', Bo too', '2']]);
    }
    // A moves it again (a copy of a copy), and many more times: the author stays.
    for (let i = 0; i < 12; i++) {
        const tab_ = i % 2 ? b : a;
        tab_.doc.transact((transaction) => {
            transaction.meta.set(NO_AUTHOR, true);
            const from = tab_.doc.getMap('form-text').get('second');
            const value = from.toString();
            from.delete(0, value.length);
            from.insert(0, value);
        });
        // The entry write (a microtask) comes before the other member's next move.
        await tick();
    }
    assert.deepEqual(parts(second(), a.authorship.rangesOf(second())), [['Ann wrote this', '1'], [', Bo too', '2']]);
});

test('in a user\'s edit, new text that is the same as deleted text is a copy; short typed text is the user\'s', async () => {
    const a = tab(1);
    const b = tab(2);
    linkDocs(a.doc, b.doc);
    a.doc.getMap('form-text').set(KEY, new Y.Text(''));
    a.text().insert(0, 'Ann wrote this');
    confirm(a, [b, 2]);
    confirm(b, [a, 1]);
    // B types "te" over "Ann ", and the binding writes "wrote this" again after it (a join of blocks
    // with an insert): "te" is B's, "wrote this" stays A's. "te" is in the deleted text, but too short.
    b.doc.transact(() => {
        b.text().delete(0, 14);
        b.text().insert(0, 'tewrote this');
    });
    await tick();
    for (const viewer of [a, b]) assert.deepEqual(parts(viewer.text(), viewer.ranges()), [['te', '2'], ['wrote this', '1']]);
});

test('authorRanges joins next ranges of the same user', () => {
    const doc = new Y.Doc();
    const ytext = doc.getText('t');
    ytext.insert(0, 'ab');
    ytext.insert(0, 'cd');
    const authors = new Map([[String(doc.clientID), { u: '4', x: [] }]]);
    assert.deepEqual(authorRanges(ytext, authors, () => '4'), [{ from: 0, to: 4, userId: '4' }]);
});
