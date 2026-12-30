// Unit test for undo and redo of the user's own changes (resources/js/undo.js), with a fake CKEditor.
// Run: node tests/unit/undo.test.mjs

import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { bindUndo, NO_STEP, textUndo, undoKeyOf } from '../../resources/js/undo.js';
import { textKind } from '../../resources/js/form-text.js';

/** A fake CKEditor command: listeners with priorities, execute, and isEnabled through refresh(). */
function command(name, editor) {
    const listeners = { execute: [], 'set:isEnabled': [] };
    const order = { highest: 0, high: 1, normal: 2, low: 3, lowest: 4 };
    const fire = (event, evt) => {
        for (const { fn } of [...listeners[event]].sort((a, b) => order[a.priority] - order[b.priority])) {
            fn(evt);
            if (evt.stopped) break;
        }
        return evt;
    };
    const cmd = {
        name,
        affectsData: true,
        isEnabled: true,
        on: (event, fn, { priority = 'normal' } = {}) => listeners[event].push({ fn, priority }),
        off: (event, fn) => (listeners[event] = listeners[event].filter((l) => l.fn !== fn)),
        // CKEditor's own stack always has a step in this test.
        refresh() {
            cmd.isEnabled = fire('set:isEnabled', { return: true }).return;
        },
        execute() {
            const evt = { stop: () => (evt.stopped = true) };
            fire('execute', evt);
            if (!evt.stopped) editor.ownRuns.push(name);
        },
        count: (event) => listeners[event].length,
    };
    return cmd;
}

function fakeEditor() {
    const docListeners = new Set();
    const editor = {
        isReadOnly: false,
        ownRuns: [],
        selections: [],
        model: {
            document: {
                selection: { anchor: 'anchor', focus: 'focus' },
                on: (event, fn) => docListeners.add(fn),
                off: (event, fn) => docListeners.delete(fn),
            },
            change: (fn) => fn({ createRange: (a, b) => [a, b], setSelection: (range) => editor.selections.push(range) }),
        },
        docListeners,
    };
    const commands = new Map([['undo', command('undo', editor)], ['redo', command('redo', editor)]]);
    editor.commands = { get: (name) => commands.get(name) };
    return editor;
}

const binding = { toRelative: (position) => `rel:${position}`, fromRelative: (rel) => rel.slice(4) };

{
    const doc = new Y.Doc();
    const fragment = doc.getXmlFragment('body');
    const origin = { source: 'test' };
    const editor = fakeEditor();
    const undo = editor.commands.get('undo');
    const redo = editor.commands.get('redo');
    const handle = bindUndo(editor, fragment, binding, origin);

    assert.equal(undo.isEnabled, false, 'undo is off while the Yjs stack is empty, also when CKEditor has a step');
    assert.equal(redo.isEnabled, false);

    // A local change of this client's binding.
    doc.transact(() => fragment.insert(0, [new Y.XmlText('mine')]), origin);
    assert.equal(undo.isEnabled, true, 'a local change turns undo on');

    // A remote change: it is not on the stack.
    handle.manager.stopCapturing();
    doc.transact(() => fragment.insert(1, [new Y.XmlText('theirs')]), 'remote');
    assert.equal(fragment.length, 2);

    undo.execute();
    assert.deepEqual(editor.ownRuns, [], "CKEditor's own undo does not run");
    assert.equal(fragment.length, 1, 'the local change is reverted');
    assert.equal(fragment.get(0).toString(), 'theirs', "the other user's change stays");
    assert.deepEqual(editor.selections, [['anchor', 'focus']], 'the selection of the step comes back');
    assert.equal(undo.isEnabled, false, 'the stack is empty again');
    assert.equal(redo.isEnabled, true, 'redo is on');

    redo.execute();
    assert.deepEqual(editor.ownRuns, [], "CKEditor's own redo does not run");
    assert.equal(fragment.length, 2, 'redo applies the change again');
    assert.equal(undo.isEnabled, true);

    // A command that CKEditor turns off (read-only mode) stays off.
    editor.isReadOnly = true;
    undo.refresh();
    assert.equal(undo.isEnabled, false, 'read-only: undo is off');
    editor.isReadOnly = false;

    handle.destroy();
    assert.equal(undo.count('execute'), 0, 'destroy removes the listeners');
    assert.equal(undo.count('set:isEnabled'), 0);
    assert.equal(editor.docListeners.size, 0);
    assert.equal(undo.isEnabled, true, "after destroy, CKEditor's own stack decides again");
    undo.execute();
    assert.deepEqual(editor.ownRuns, ['undo'], "after destroy, CKEditor's own undo runs");
}

/** Two docs that send each update at once, a Y.Text in each, and A's text undo. */
function textPair() {
    const da = new Y.Doc();
    const db = new Y.Doc();
    da.on('update', (u, o) => o !== 'remote' && Y.applyUpdate(db, u, 'remote'));
    db.on('update', (u, o) => o !== 'remote' && Y.applyUpdate(da, u, 'remote'));
    const ta = da.getText('t');
    const tb = db.getText('t');
    const origin = { source: 'a' };
    const input = { selectionStart: 0, selectionEnd: 0, setSelectionRange(s, e) { this.selectionStart = s; this.selectionEnd = e; } };
    const undo = textUndo(ta, origin, () => input);
    const typeA = (index, text, meta = null) => da.transact((tr) => {
        if (meta) tr.meta.set(meta, true);
        ta.insert(index, text);
        input.selectionStart = input.selectionEnd = index + text.length;
    }, origin);
    return { da, db, ta, tb, undo, input, typeA };
}

// A types, B types, A undoes: only A's text goes. Redo brings it back.
{
    const { ta, tb, undo, typeA } = textPair();
    typeA(0, 'Hello');
    tb.insert(5, ' world');
    undo.undo();
    assert.equal(ta.toString(), ' world', "undo takes A's text only");
    assert.equal(tb.toString(), ' world', "B's text stays on B too");
    undo.redo();
    assert.equal(ta.toString(), 'Hello world', 'redo brings it back');
    undo.destroy();
}

// Keystrokes closer together than the capture time are one step; a write with NO_STEP is no step.
{
    const { ta, undo, typeA } = textPair();
    typeA(0, 'Stored', NO_STEP);
    undo.stopCapturing();
    typeA(6, ' a');
    typeA(8, 'b');
    undo.undo();
    assert.equal(ta.toString(), 'Stored', 'the two keystrokes are one step');
    assert.equal(undo.canUndo(), false, 'the stored value is no step');
    undo.destroy();
}

// Undo restores the caret of the step in the focused input, also after a remote change before it.
{
    const { tb, undo, input, typeA } = textPair();
    typeA(0, 'ab');
    undo.stopCapturing();
    tb.insert(0, 'XYZ');
    input.selectionStart = input.selectionEnd = 0;
    undo.undo();
    assert.deepEqual([input.selectionStart, input.selectionEnd], [3, 3], 'the caret is at the step, behind the remote text');
    undo.destroy();
}

// The first edit of a text that the room lacks is an undo step; the empty text before it is not.
{
    globalThis.document ??= { addEventListener() {}, removeEventListener() {}, activeElement: null };
    const doc = new Y.Doc();
    const ctx = {
        doc, texts: doc.getMap('form-text'), controls: new Map(), last: new Map(), origin: {},
        scope: { root: () => ({ querySelectorAll: () => [] }), contains: () => false },
        mayWrite: () => true, unauthored: (fn) => fn(),
    };
    const text = textKind(ctx);
    text.push('k', 'abc');
    assert.deepEqual(text.status('k').steps, { undo: 1, redo: 0 }, 'the first edit is a step');
    text.destroy();
}

// The keys: Cmd/Ctrl+Z undoes, Shift+Cmd/Ctrl+Z and Ctrl+Y redo. Other keys are not undo keys.
{
    const key = (k, mods = {}) => undoKeyOf({ key: k, ...mods });
    assert.equal(key('z', { metaKey: true }), 'undo');
    assert.equal(key('z', { ctrlKey: true }), 'undo');
    assert.equal(key('Z', { metaKey: true, shiftKey: true }), 'redo');
    assert.equal(key('Z', { ctrlKey: true, shiftKey: true }), 'redo');
    assert.equal(key('y', { ctrlKey: true }), 'redo');
    assert.equal(key('y', { metaKey: true }), null, 'Cmd+Y is not redo');
    assert.equal(key('z'), null);
    assert.equal(key('z', { metaKey: true, altKey: true }), null);
    assert.equal(key('a', { metaKey: true }), null);
}

console.log('undo: all checks passed');
