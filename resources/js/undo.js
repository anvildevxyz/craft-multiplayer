// Undo and redo of the user's own changes only.
//
// CKEditor's undo reverts its own batches. In a shared field, that can revert text that another user
// typed later, or fail because the other changes moved the content. So the editor's `undo` and `redo`
// commands (buttons and keystrokes) go to a Yjs UndoManager. It tracks only the transactions of this
// client's binding and reverts them on the current shared state. Other users' changes stay.
// Plain text inputs get the same (textUndo): the browser's own undo stops working after a
// remote change sets the input's value.

import * as Y from 'yjs';

// Changes closer together than this are one undo step, like typing a word.
const CAPTURE_TIMEOUT = 500;

/** A transaction with this meta key is no undo step: a fill of an empty field, a stored value. */
export const NO_STEP = 'multiplayer.noStep';

/** A Yjs UndoManager for `type` that tracks only the transactions of `origin`. */
function ownUndo(type, origin) {
    return new Y.UndoManager(type, {
        trackedOrigins: new Set([origin]),
        captureTimeout: CAPTURE_TIMEOUT,
        captureTransaction: (transaction) => !transaction.meta.has(NO_STEP),
    });
}

export function bindUndo(editor, fragment, binding, origin) {
    const manager = ownUndo(fragment, origin);
    const selection = editor.model.document.selection;
    const cleanups = [];

    // Each step keeps the selection from when it was made, as relative positions, to restore it.
    const onAdded = ({ stackItem }) => {
        if (stackItem.meta.has('selection')) return;
        stackItem.meta.set('selection', {
            anchor: binding.toRelative(selection.anchor),
            focus: binding.toRelative(selection.focus),
        });
    };
    const onPopped = ({ stackItem }) => {
        const saved = stackItem.meta.get('selection');
        const anchor = saved?.anchor && binding.fromRelative(saved.anchor);
        const focus = saved?.focus && binding.fromRelative(saved.focus);
        if (anchor && focus) {
            editor.model.change((writer) => writer.setSelection(writer.createRange(anchor, focus)));
        }
        refresh();
    };
    manager.on('stack-item-added', onAdded);
    manager.on('stack-item-added', refresh);
    manager.on('stack-item-popped', onPopped);
    manager.on('stack-cleared', refresh);

    for (const [name, run, can] of [
        ['undo', () => manager.undo(), () => manager.canUndo()],
        ['redo', () => manager.redo(), () => manager.canRedo()],
    ]) {
        const command = editor.commands.get(name);
        if (!command) continue;
        const onExecute = (evt) => {
            evt.stop();
            run();
        };
        // The command is enabled when the Yjs stack has a step, not CKEditor's own stack.
        // A command that CKEditor forces off (read-only mode) stays off.
        const onSetEnabled = (evt) => {
            if (evt.return === false || command.affectsData && editor.isReadOnly) {
                evt.return = false;
                return;
            }
            evt.return = can();
        };
        command.on('execute', onExecute, { priority: 'highest' });
        command.on('set:isEnabled', onSetEnabled, { priority: 'lowest' });
        cleanups.push(() => {
            command.off('execute', onExecute);
            command.off('set:isEnabled', onSetEnabled);
            command.refresh();
        });
    }

    function refresh() {
        for (const name of ['undo', 'redo']) editor.commands.get(name)?.refresh();
    }

    // CKEditor refreshes commands on model changes. A remote change can also add or empty a step.
    const onChange = () => refresh();
    editor.model.document.on('change', onChange);
    cleanups.push(() => editor.model.document.off('change', onChange));
    refresh();

    return {
        manager,
        destroy() {
            for (const cleanup of cleanups) cleanup();
            manager.destroy();
        },
    };
}

/** Does an input have a caret and a selection? An email input has none: its selectionStart is null. */
export const hasSelection = (input) => typeof input?.selectionStart === 'number';

/**
 * Undo and redo of the user's own changes in a plain text input or textarea. Returns a Yjs
 * UndoManager. `input()` gives the focused input of the text, or null. Each step keeps the caret and the
 * selection as relative positions, and undo and redo restore them in the focused input. The text
 * binding writes the new text to the input (the UndoManager's transactions are remote for it).
 */
export function textUndo(ytext, origin, input) {
    const manager = ownUndo(ytext, origin);
    manager.on('stack-item-added', ({ stackItem }) => {
        if (stackItem.meta.has('selection')) return;
        const el = input();
        if (!hasSelection(el)) return;
        const at = (index) => Y.createRelativePositionFromTypeIndex(ytext, Math.min(index, ytext.length));
        stackItem.meta.set('selection', [at(el.selectionStart), at(el.selectionEnd)]);
    });
    manager.on('stack-item-popped', ({ stackItem }) => {
        const el = input();
        const saved = stackItem.meta.get('selection');
        if (!saved || !hasSelection(el)) return;
        const [start, end] = saved.map((relative) => Y.createAbsolutePositionFromRelativePosition(relative, ytext.doc));
        if (start?.type === ytext && end?.type === ytext) el.setSelectionRange(start.index, end.index);
    });
    return manager;
}

/**
 * The undo action of a keydown event: 'undo' (Cmd/Ctrl+Z), 'redo' (Shift+Cmd/Ctrl+Z, Ctrl+Y) or null.
 */
export function undoKeyOf(event) {
    if (event.altKey || !(event.metaKey || event.ctrlKey)) return null;
    const key = event.key?.toLowerCase();
    if (key === 'z') return event.shiftKey ? 'redo' : 'undo';
    if (key === 'y' && event.ctrlKey && !event.metaKey && !event.shiftKey) return 'redo';
    return null;
}
