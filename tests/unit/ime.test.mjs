// Unit test of the text kind of the form binding (resources/js/form-text.js) with an IME composition,
// and of a text control that was not alive at its adopt. A fake ctx and a fake input; no renderer.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as Y from 'yjs';
import './css-escape.mjs';

const listeners = new Map();
globalThis.document = {
    activeElement: null,
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type) => listeners.delete(type),
};
const { textKind } = await import('../../resources/js/form-text.js');
const { linkDocs } = await import('./form-harness.mjs');

const KEY = JSON.stringify(['title']);

/** A text kind on its own doc, linked to a second doc `other` (the other member). */
function setup(text) {
    const doc = new Y.Doc();
    const other = new Y.Doc();
    linkDocs(doc, other);
    const control = { value: text };
    const input = {
        value: text,
        selectionStart: text.length,
        selectionEnd: text.length,
        selectionDirection: 'none',
        matches: () => true,
        setSelectionRange(start, end) {
            this.selectionStart = start;
            this.selectionEnd = end;
        },
    };
    const box = { querySelector: () => input };
    const ctx = {
        doc,
        texts: doc.getMap('form-text'),
        controls: new Map([[KEY, control]]),
        last: new Map(),
        scope: { root: () => ({ querySelectorAll: () => [box] }), contains: () => true },
        origin: { source: 'test' },
        alive: () => ctx.isAlive,
        isAlive: true,
        readText: (c) => c.value,
        writeText: (c, value) => (c.value = value),
        mayWrite: () => true,
        mayCreate: () => true,
        textKeyOf: () => KEY,
        unauthored: (fn) => fn(),
        scheduleRender() {},
    };
    const kind = textKind(ctx);
    kind.adopt(KEY, control);
    document.activeElement = input;
    return { kind, ctx, control, input, remote: other.getMap('form-text').get(KEY) };
}

/** The user types with an IME: the input changes, and the composition ends. */
function compose(input, at, text) {
    listeners.get('compositionstart')({ target: input });
    input.value = input.value.slice(0, at) + text + input.value.slice(at);
    input.selectionStart = input.selectionEnd = at + text.length;
}
const endComposition = (input) => listeners.get('compositionend')({ target: input });

test('a remote change during an IME composition stays, and the composed text goes in too', () => {
    const { kind, input, remote, control } = setup('foo');
    compose(input, 3, 'あ');
    remote.insert(0, 'Hello ');
    assert.equal(input.value, 'fooあ', 'the input waits for the end of the composition');
    endComposition(input);
    assert.equal(remote.toString(), 'Hello fooあ', "the other member's text stays");
    assert.equal(input.value, 'Hello fooあ');
    assert.equal(control.value, 'Hello fooあ');
    assert.equal(input.selectionEnd, 10, 'the caret stays after the composed text');
    kind.destroy();
});

test('remote changes on both sides of the composition: the composed text and the caret stay in their place', () => {
    const { kind, input, remote } = setup('foo bar');
    compose(input, 3, 'あ');
    remote.insert(0, 'H');
    remote.insert(8, '!');
    endComposition(input);
    assert.equal(remote.toString(), 'Hfooあ bar!');
    assert.equal(input.value, 'Hfooあ bar!');
    assert.equal(input.selectionEnd, 5, 'the caret is after the composed text, not at the end');
    kind.destroy();
});

test('a composition without remote changes goes in as typed', () => {
    const { kind, input, remote } = setup('foo');
    compose(input, 0, 'あ');
    endComposition(input);
    assert.equal(remote.toString(), 'あfoo');
    kind.destroy();
});

test('a control that was not alive at its adopt takes the room text, not its old value', () => {
    const { kind, ctx, input, remote, control } = setup('Room');
    // The control is adopted again while it is not alive (a deleted Matrix block).
    ctx.isAlive = false;
    input.value = control.value = 'Old';
    kind.adopt(KEY, control);
    // The block is back: the next check finds the control alive.
    ctx.isAlive = true;
    kind.check(KEY, control);
    assert.equal(remote.toString(), 'Room', "the old value does not go into the room");
    assert.equal(control.value, 'Room');
    kind.destroy();
});

test('a keystroke in a control that was not alive at its adopt does not send its old value', () => {
    const { kind, ctx, input, remote, control } = setup('Room');
    ctx.isAlive = false;
    input.value = control.value = 'Old';
    kind.adopt(KEY, control);
    ctx.isAlive = true;
    // The user types before the next check (fields.js onInput).
    input.value = 'Old!';
    kind.push(KEY, input.value);
    assert.equal(remote.toString(), 'Room');
    assert.equal(input.value, 'Room');
    kind.destroy();
});

test('an email input (no selection) takes the merged text without an error', () => {
    const { kind, input, remote } = setup('a@b.c');
    compose(input, 5, 'h');
    input.selectionStart = input.selectionEnd = null;
    input.setSelectionRange = () => {
        throw new Error('The input type does not support selection');
    };
    remote.insert(0, 'x');
    endComposition(input);
    assert.equal(remote.toString(), 'xa@b.ch');
    assert.equal(input.value, 'xa@b.ch');
    kind.destroy();
});

test('an adopt during the composition does not lose the composed text', () => {
    const { kind, input, remote, control } = setup('foo');
    compose(input, 3, 'あ');
    // A scan adopts the control again (a new renderer).
    kind.adopt(KEY, control);
    endComposition(input);
    assert.equal(remote.toString(), 'fooあ');
    kind.destroy();
});

test('a fill during the composition: the composed text goes in once', () => {
    const { kind, input, remote, control } = setup('foo');
    compose(input, 3, 'あ');
    remote.insert(0, 'H');
    // A stored value from outside the room (applyStored) during the composition.
    kind.applyStored(KEY, control, 'Hfoo bar');
    input.value = 'Hfoo barあ';
    input.selectionStart = input.selectionEnd = 9;
    endComposition(input);
    assert.equal(remote.toString(), 'Hfoo barあ');
    kind.destroy();
});

test('a remote change while the control is not alive, during the composition, is not lost', () => {
    const { kind, ctx, input, remote } = setup('foo');
    compose(input, 3, 'あ');
    ctx.isAlive = false;
    remote.insert(0, 'H');
    ctx.isAlive = true;
    endComposition(input);
    assert.equal(remote.toString(), 'Hfooあ');
    assert.equal(input.value, 'Hfooあ', 'the input shows the merged text');
    kind.destroy();
});

test('an adopt during the composition keeps the remote changes exact', () => {
    const { kind, input, remote, control } = setup('ab');
    compose(input, 1, 'Z');
    remote.insert(0, 'X');
    remote.insert(3, 'Y');
    kind.adopt(KEY, control);
    endComposition(input);
    assert.equal(remote.toString(), 'XaZbY');
    kind.destroy();
});

test('a composition in an input that does not show the room text yet: the composed text goes into the room text', () => {
    const { kind, ctx, input, remote, control } = setup('foo');
    // A remote change while the control is not alive: the input still shows 'foo'.
    ctx.isAlive = false;
    remote.insert(0, 'Hello ');
    ctx.isAlive = true;
    compose(input, 3, 'あ');
    endComposition(input);
    assert.equal(remote.toString(), 'Hello fooあ');
    assert.equal(input.value, 'Hello fooあ');
    kind.destroy();
});

test('a composition after an adopt that found the control not alive keeps the composed text', () => {
    const { kind, ctx, input, remote, control } = setup('Room');
    ctx.isAlive = false;
    kind.adopt(KEY, control);
    ctx.isAlive = true;
    compose(input, 4, '日本');
    endComposition(input);
    assert.equal(remote.toString(), 'Room日本');
    kind.destroy();
});

// No compositionend comes for an input that Craft took out of the page.
test('an input that leaves the page during a composition: the key does not wait, and the room text stays', () => {
    const { kind, input, remote, control } = setup('foo');
    compose(input, 3, 'あ');
    remote.insert(0, 'Hello ');
    input.isConnected = false;
    remote.insert(remote.length, '!');
    assert.equal(control.value, 'Hello foo!', 'the control takes the room text');
    // Craft draws the control again: the input shows the control's value.
    input.isConnected = true;
    input.value = control.value;
    kind.check(KEY, control);
    assert.equal(remote.toString(), 'Hello foo!', 'the next check deletes nothing');
    input.value = 'Hello foo!?';
    kind.check(KEY, control);
    assert.equal(remote.toString(), 'Hello foo!?', 'the key syncs again');
    kind.destroy();
});

test('an input that loses the focus during a composition: the composition ends there', () => {
    const { kind, input, remote } = setup('foo');
    compose(input, 3, 'あ');
    remote.insert(0, 'Hello ');
    listeners.get('focusout')({ target: input });
    assert.equal(remote.toString(), 'Hello fooあ', 'the composed text goes in, and the remote text stays');
    assert.equal(input.value, 'Hello fooあ');
    // A compositionend after it changes nothing.
    endComposition(input);
    remote.insert(0, '>');
    assert.equal(input.value, '>Hello fooあ', 'the key does not wait');
    kind.destroy();
});

test('the focus of another input does not end a composition', () => {
    const { kind, input, remote } = setup('foo');
    compose(input, 3, 'あ');
    listeners.get('focusout')({ target: {} });
    remote.insert(0, 'Hello ');
    assert.equal(input.value, 'fooあ', 'the input still waits');
    endComposition(input);
    assert.equal(remote.toString(), 'Hello fooあ');
    kind.destroy();
});
