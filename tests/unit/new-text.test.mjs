// Unit test of the text kind of the form binding (resources/js/form-text.js) for a text field that the
// room lacks (a new Matrix block, a field that a condition shows): only the member who may create its
// Y.Text does; the edit of another member waits for that text and goes into it.
// Run: node --test tests/unit/new-text.test.mjs
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import * as Y from 'yjs';
import './css-escape.mjs';

globalThis.document = { activeElement: null, addEventListener() {}, removeEventListener() {} };
const { textKind, CREATE_WAIT } = await import('../../resources/js/form-text.js');
const { linkDocs } = await import('./form-harness.mjs');

mock.timers.enable({ apis: ['setTimeout'] });

const KEY = JSON.stringify(['fields', 'blocks', 'entries', 'u9', 'fields', 'note']);

/** The text kind of one member, with the field's control and input. `leader`: it may create the text. */
function member(text, leader) {
    const doc = new Y.Doc();
    const control = { value: text };
    const input = { value: text, selectionStart: 0, selectionEnd: 0, selectionDirection: 'none', matches: () => true, setSelectionRange() {} };
    const ctx = {
        doc,
        texts: doc.getMap('form-text'),
        controls: new Map([[KEY, control]]),
        last: new Map(),
        scope: { root: () => ({ querySelectorAll: () => [{ querySelector: () => input }] }), contains: () => true },
        origin: { source: 'test' },
        alive: () => true,
        readText: (c) => c.value,
        writeText: (c, value) => (c.value = value),
        mayWrite: () => true,
        mayCreate: () => leader,
        textKeyOf: () => KEY,
        unauthored: (fn) => fn(),
        safely: (key, fn) => fn(),
        scheduleRender() {},
    };
    const kind = textKind(ctx);
    /** The user types: the input shows `value`, and the input event sends it. */
    const type = (value) => {
        input.value = value;
        control.value = value;
        kind.push(KEY, value);
    };
    const m = { doc, kind, input, ctx, type, alive: true, leader, text: () => doc.getMap('form-text').get(KEY)?.toString() };
    ctx.alive = () => m.alive;
    ctx.mayCreate = () => m.leader;
    m.adopt = () => {
        ctx.controls.set(KEY, control);
        kind.adopt(KEY, control);
    };
    /** The control leaves the form, as dropControl() in fields.js does it. */
    m.drop = () => {
        ctx.controls.delete(KEY);
        ctx.last.delete(KEY);
        kind.forget(KEY);
    };
    m.check = () => kind.check(KEY, control);
    return m;
}

test("two members type in a new field before the leader's text arrives: both texts stay", () => {
    const a = member('Note', true);
    const b = member('Note', false);
    const c = member('Note', false);
    const link = linkDocs(a.doc, b.doc, c.doc);
    link.pause();
    for (const m of [a, b, c]) m.adopt();
    b.type('B Note');
    c.type('Note C');
    assert.equal(b.text(), undefined, 'B does not create the text');
    assert.equal(c.text(), undefined, 'C does not create the text');
    link.flush();
    for (const m of [a, b, c]) assert.equal(m.text(), 'B Note C');
    assert.equal(b.input.value, 'B Note C');
    assert.equal(c.input.value, 'B Note C');
    // The next keystroke is a normal edit.
    b.type('B Note C!');
    assert.equal(a.text(), 'B Note C!');
});

test("the leader's text has a change of the leader: the member's edit goes into it", () => {
    const a = member('Note', true);
    const b = member('Note', false);
    const link = linkDocs(a.doc, b.doc);
    link.pause();
    a.adopt();
    b.adopt();
    a.type('Notes');
    b.type('My Note');
    link.flush();
    assert.equal(a.text(), 'My Notes');
    assert.equal(b.input.value, 'My Notes');
});

test('no text arrives (the leader lacks the field): the member creates the text after the wait', () => {
    const b = member('Note', false);
    const other = new Y.Doc();
    linkDocs(b.doc, other);
    b.adopt();
    b.type('Note!');
    b.type('Note!!');
    mock.timers.tick(CREATE_WAIT - 1);
    assert.equal(b.text(), undefined);
    mock.timers.tick(1);
    assert.equal(b.text(), 'Note!!');
    assert.equal(other.getMap('form-text').get(KEY).toString(), 'Note!!');
});

test('a field that leaves the form for good ends the wait', () => {
    const b = member('Note', false);
    b.adopt();
    b.type('Note!');
    b.drop();
    mock.timers.tick(CREATE_WAIT * 4);
    assert.equal(b.text(), undefined);
});

test("a control that leaves the form and comes again in the wait keeps the user's edit", () => {
    const a = member('', true);
    const b = member('', false);
    const link = linkDocs(a.doc, b.doc);
    link.pause();
    a.adopt();
    b.adopt();
    b.type('Hello');
    b.drop();
    b.adopt();
    link.flush();
    assert.equal(a.text(), 'Hello');
    assert.equal(b.input.value, 'Hello');
    // The same, and no text arrives: the member creates the text after the wait.
    const c = member('', false);
    c.adopt();
    c.type('Hello');
    c.drop();
    c.adopt();
    mock.timers.tick(CREATE_WAIT);
    assert.equal(c.text(), 'Hello');
});

test("two members create the text of a field at the same time: the edit in the text that lost goes into the other", () => {
    for (const [idB, idC] of [[1, 2], [2, 1]]) {
        const b = member('Note', false);
        const c = member('Note', false);
        b.doc.clientID = idB;
        c.doc.clientID = idC;
        const link = linkDocs(b.doc, c.doc);
        link.pause();
        b.adopt();
        c.adopt();
        b.type('B Note');
        c.type('Note C');
        mock.timers.tick(CREATE_WAIT);
        link.flush();
        for (const m of [b, c]) assert.equal(m.text(), 'B Note C');
        for (const m of [b, c]) assert.equal(m.input.value, 'B Note C');
    }
});

test("the leader's late text does not replace the text that a member created after the wait", () => {
    for (const [idA, idB] of [[1, 2], [2, 1]]) {
        const a = member('Note', true);
        const b = member('Note', false);
        a.doc.clientID = idA;
        b.doc.clientID = idB;
        const link = linkDocs(a.doc, b.doc);
        link.pause();
        b.adopt();
        b.type('Note of B');
        mock.timers.tick(CREATE_WAIT);
        a.adopt();
        link.flush();
        assert.equal(a.text(), 'Note of B');
        assert.equal(b.text(), 'Note of B');
    }
});

test("the leader's text arrives while the control is not alive: the member's edit goes into it later", () => {
    const a = member('Note', true);
    const b = member('Note', false);
    const link = linkDocs(a.doc, b.doc);
    link.pause();
    a.adopt();
    b.adopt();
    a.type('Notes of A');
    b.type('B Note');
    b.alive = false;
    link.flush();
    b.alive = true;
    b.check();
    assert.equal(a.text(), 'B Notes of A');
    assert.equal(b.input.value, 'B Notes of A');
});

test('text typed before an IME composition stays when the leader text arrives in the composition', () => {
    const listeners = {};
    globalThis.document.addEventListener = (name, fn) => (listeners[name] = fn);
    const a = member('Note', true);
    const b = member('Note', false);
    globalThis.document.addEventListener = () => {};
    const link = linkDocs(a.doc, b.doc);
    link.pause();
    a.adopt();
    b.adopt();
    b.type('B Note');
    listeners.compositionstart({ target: b.input });
    b.input.value = 'B Noteあ';
    link.flush();
    b.input.selectionStart = b.input.selectionEnd = 7;
    listeners.compositionend({ target: b.input });
    assert.equal(a.text(), 'B Noteあ');
    assert.equal(b.input.value, 'B Noteあ');
});

test("a keystroke in the input of a control that left the form creates no text", () => {
    for (const leader of [true, false]) {
        const b = member('one', leader);
        b.doc.transact(() => b.doc.getMap('form-text').set(KEY, new Y.Text('one')), 'remote');
        b.adopt();
        // Another member deleted the block: its keys go, and the control is not alive.
        b.doc.transact(() => b.doc.getMap('form-text').delete(KEY), 'remote');
        b.alive = false;
        b.type('one!');
        mock.timers.tick(CREATE_WAIT);
        assert.equal(b.text(), undefined, 'the control is in the form and not alive');
        b.drop();
        b.type('one!!');
        mock.timers.tick(CREATE_WAIT * 4);
        assert.equal(b.text(), undefined, 'the control left the form');
    }
});
