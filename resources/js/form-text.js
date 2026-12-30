// Text controls of the form binding (Title, Plain Text, Email, JSON, Markdown): a Y.Text for each field
// in 'form-text'. Characters merge, so two users can type in the same field at the same time.

import * as Y from 'yjs';
import { inputOf } from './renderers.js';
import { hasSelection, NO_STEP, textUndo, undoKeyOf } from './undo.js';

/**
 * The smallest single edit that turns a into b. Edits at different places can give the same text: a
 * space typed before or after another space. `caret` is the place of the caret in b after the user's
 * edit, or null. With it, the edit ends at the caret when it can, so that the text goes where the user
 * typed it (and gets the right author, authorship.js). Without it, the edit is as late as possible.
 */
export function diff(a, b, caret = null) {
    const same = (end) => a[a.length - 1 - end] === b[b.length - 1 - end];
    // Keep each pair of UTF-16 surrogates (an emoji) whole: Yjs writes U+FFFD for half of one. Most
    // emoji start with the same unit, so the common start can end inside a pair: end it before.
    const low = (at) => (a.charCodeAt(at) & 0xfc00) === 0xdc00;
    let start = 0;
    while (start < a.length && start < b.length && a[start] === b[start]) start++;
    if (start > 0 && low(start)) start--;
    let end = 0;
    while (end < a.length - start && end < b.length - start && same(end)) end++;
    if (caret !== null) {
        // The edit keeps its size and moves to the left while the text before it repeats at its end.
        const kept = start + end;
        let suffix = end;
        // A longer common end than the caret allows does not change the result.
        const limit = Math.min(a.length, b.length - caret);
        while (suffix < limit && same(suffix)) suffix++;
        start = Math.min(start, Math.max(0, kept - suffix, kept - (b.length - caret)));
        end = kept - start;
        if (start > 0 && low(start)) start--;
    }
    // Two emoji can share the second unit (U+1F600 and U+1FA00): the common end can start inside a pair.
    if (low(a.length - end)) end--;
    return { index: start, remove: a.length - start - end, insert: b.slice(start, b.length - end) };
}

/**
 * Moves an index through a Yjs text delta, as a Yjs relative position would move. The index is in the
 * text before the change; the delta can have many changes. An insert at the index pushes it to the
 * right (with `stay`: it stays left of the insert). When the character after the index is deleted, the
 * index goes to the place of the delete.
 */
export function transform(index, delta, stay = false) {
    // A place in the text before the change, and the same place in the text after it.
    let before = 0;
    let after = 0;
    for (const op of delta) {
        if (op.insert !== undefined) {
            if (stay && index === before) return after;
            after += typeof op.insert === 'string' ? op.insert.length : 1;
            continue;
        }
        const length = op.retain ?? op.delete ?? 0;
        if (index < before + length) return op.retain ? after + index - before : after;
        before += length;
        if (op.retain) after += length;
    }
    return after + index - before;
}

/**
 * Puts the user's own edit (from `base` to `value`) into `current`, the text after the other members'
 * changes since `base`. `deltas` are those changes (Yjs text deltas, in order); null when they are not
 * known (then one edit from `base` to `current` stands for them). The edit moves with those changes.
 * Text that the edit replaces goes, also when another member typed into it. Returns the new text, and
 * the caret after the user's edit.
 */
export function rebaseEdit(base, value, current, caret = null, deltas = null) {
    const own = diff(base, value, caret);
    let remote = deltas;
    if (!remote) {
        const { index, remove, insert } = diff(base, current);
        remote = [[{ retain: index }, { delete: remove }, { insert }]];
    }
    const move = (index, stay) => remote.reduce((at, delta) => transform(at, delta, stay), index);
    const start = move(own.index, false);
    const end = Math.max(start, move(own.index + own.remove, true));
    return { text: current.slice(0, start) + own.insert + current.slice(end), caret: start + own.insert.length };
}

// A member who may not create the text of a field that the room lacks waits this long for the text of
// the member who may (the leader). Then it creates the text itself: the leader's page can lack the field.
export const CREATE_WAIT = 2000;
// An edit that waits stays for this many waits when its control is not in the form (a new renderer
// takes its place) or not alive.
const WAIT_TRIES = 3;
// The binding knows this many keys of controls that left the form.
const LEFT_MAX = 500;

// The undo action of a beforeinput event (the Edit menu, the context menu).
const HISTORY = { historyUndo: 'undo', historyRedo: 'redo' };

/** The handler of the 'text' kind. ctx is the binding (fields.js). */
export function textKind(ctx) {
    const { doc, texts, controls, last, scope, origin } = ctx;
    // The Y.Text that each key observes, with its observer and its undo (undo.js, own changes only).
    const observed = new Map();
    // The text control with an open IME composition: { key, input, ytext, base, deltas }. ytext: the
    // Y.Text at the start; base: the input's text at the start (or the text of a fill); deltas: the remote
    // changes since then (null: not known, when the input did not show the room's text, or after a new
    // Y.Text).
    let composing = null;
    // The user's edits of a field that the room lacks, on a client that may not create its Y.Text: key →
    // { base, timer, tries }. base: the text before the edits. Two members who each put a new Y.Text into
    // the map lose one of them, with its characters. So the edit waits for the room's text and goes into
    // it (push); after CREATE_WAIT, this client creates the text.
    const waiting = new Map();
    const stopWaiting = (key) => {
        clearTimeout(waiting.get(key)?.timer);
        return waiting.delete(key);
    };
    // The keys whose control left the form and did not come again (forget), the last LEFT_MAX of them.
    const left = new Set();
    // The texts that an edit of the user created: key → { ytext, base }. When the text of another member
    // who created it at the same time wins, the user's edit goes into that text (onTexts).
    const created = new Map();
    /** The text that the user sees in the control of a key. */
    const shown = (key) => {
        const input = inputOf(scope, key);
        return input ? input.value : ctx.readText(controls.get(key));
    };
    /**
     * The open composition, or null. Craft can take the input out of the page during a composition (a
     * new layout). No compositionend comes then, and the key would wait for it without end. So the
     * composition ends, and the control takes the room's text.
     */
    const composition = () => {
        if (composing?.input.isConnected === false) {
            const { key } = composing;
            composing = null;
            apply(key, null);
        }
        return composing;
    };
    // A write that is not the user's edit (step false) is no undo step: a fill, a stored value.
    const transact = (fn, step) => doc.transact((transaction) => {
        if (!step) transaction.meta.set(NO_STEP, true);
        fn();
    }, origin);
    // The focused input of a key: an undo step comes from it, and undo puts its caret back there.
    const focusedInput = (key) => {
        const el = globalThis.document?.activeElement;
        return el?.matches?.('input, textarea') && ctx.textKeyOf(el) === key ? el : null;
    };

    function apply(key, delta) {
        const control = controls.get(key);
        const ytext = texts.get(key);
        if (!control || !ytext) return;
        // During a composition, the input waits: keep the remote changes for its end. A call without a
        // delta changes the text only when the Y.Text is a new one.
        const open = composition();
        if (open?.key === key) {
            if (delta) open.deltas?.push(delta);
            else if (ytext !== open.ytext) open.deltas = null;
            return;
        }
        if (!ctx.alive(control)) return;
        // The room's text of a field in which the user typed before it came: the edit goes into it.
        if (waiting.has(key)) return void push(key, shown(key));
        const next = ytext.toString();
        const input = inputOf(scope, key);
        const focused = input && document.activeElement === input;
        let selection = null;
        if (focused && delta && hasSelection(input)) {
            selection = [transform(input.selectionStart, delta), transform(input.selectionEnd, delta), input.selectionDirection];
        }
        last.set(key, next);
        // The input first: a read of the renderer's value is the slower test.
        if ((!input || input.value === next) && ctx.readText(control) === next) return;
        // Set the DOM value at once: Vue updates the input on its next tick, and a keystroke in
        // between would compare against the old value.
        if (input && input.value !== next) input.value = next;
        ctx.writeText(control, next);
        if (selection) input.setSelectionRange(...selection);
        ctx.scheduleRender();
    }

    function observe(key, ytext) {
        if (observed.get(key)?.ytext === ytext) return;
        const previous = observed.get(key);
        previous?.ytext.unobserve(previous.fn);
        previous?.undo?.destroy();
        const fn = (event, transaction) => {
            if (transaction.origin === origin) return;
            apply(key, event.delta);
        };
        ytext.observe(fn);
        // The undo of a text comes with the user's first edit of it (push): a page can have hundreds of texts.
        observed.set(key, { ytext, fn, undo: null });
    }

    /** True when the control of a key is in the form and alive, with no open composition. */
    const usable = (key) => {
        const control = controls.get(key);
        return !!control && ctx.alive(control) && composition()?.key !== key;
    };

    /** Keeps the user's edit of a key from the text `base` until the room has the text, or the wait ends. */
    function hold(key, base) {
        const entry = { base, timer: null, tries: 0 };
        const arm = () => {
            entry.timer = setTimeout(() => {
                if (waiting.get(key) !== entry) return;
                // A control that a new renderer replaces comes again, and a composition ends: wait again.
                if (!usable(key)) return void (composing?.key === key || ++entry.tries < WAIT_TRIES ? arm() : waiting.delete(key));
                ctx.safely(key, () => {
                    if (texts.has(key)) return void apply(key, null);
                    waiting.delete(key);
                    last.set(key, entry.base);
                    push(key, shown(key), true, null, false);
                });
            }, CREATE_WAIT);
        };
        waiting.set(key, entry);
        arm();
    }

    /**
     * Writes a value to the text of a key. `step`: the user's edit, an undo step (false: a fill).
     * `at`: the caret after the user's edit in `value`, when the focused input does not show it yet.
     * `wait`: false when the user's edit must not wait for the room's text (after CREATE_WAIT).
     */
    function push(key, value, step = true, at = null, wait = true) {
        if (!ctx.mayWrite(key)) return;
        let ytext = texts.get(key);
        const held = waiting.get(key);
        if (ytext || !step) stopWaiting(key);
        else {
            // The user's edit creates no text for a control that left the form: the input of a deleted
            // Matrix block stays on the page for a moment, and its key must not come back.
            const control = controls.get(key);
            if (control ? !ctx.alive(control) : left.has(key)) return;
            if (wait && ctx.mayCreate?.(key) === false) {
                if (!held) hold(key, last.get(key) ?? '');
                return;
            }
        }
        // The edit waited for this text: only the user's change from the text before goes into it. The
        // input shows the user's text and not the room's, so a plain write would undo the room's text.
        if (step && ytext && held) {
            const current = ytext.toString();
            last.set(key, current);
            if (value !== held.base) {
                const own = focusedInput(key);
                const merged = rebaseEdit(held.base, value, current, at ?? (hasSelection(own) && own.selectionStart === own.selectionEnd ? own.selectionEnd : null));
                push(key, merged.text, true, merged.caret);
                apply(key, null);
                if (own && focusedInput(key) === own && hasSelection(own)) own.setSelectionRange(merged.caret, merged.caret);
                return;
            }
            apply(key, null);
            return;
        }
        // The user's edit in a control without a last text (its adopt found it not alive, or its join
        // failed): the input can show an old value, so the room's text wins.
        if (step && ytext && !last.has(key)) {
            apply(key, null);
            return;
        }
        const create = (text) => {
            ytext = new Y.Text(text);
            texts.set(key, ytext);
            observe(key, ytext);
            if (step) created.set(key, { ytext, base: text });
        };
        // The room lacks the field: its value from before this change goes in first, with no author
        // (authorship.js) and as no undo step. Then the change goes in as the user's own. (An undo
        // manager does not see a change to a text that its transaction made.) A fill goes in with the
        // new text, in one update: a member whose edit waits for this text must not get it empty first.
        if (!ytext) ctx.unauthored(() => transact(() => create(step ? (last.get(key) ?? '') : value), false));
        const before = ytext.toString();
        if (before === value) {
            last.set(key, value);
            return;
        }
        observe(key, ytext);
        const entry = observed.get(key);
        if (step && !entry.undo) {
            entry.undo = textUndo(ytext, origin, () => focusedInput(key));
            ctx.trackUndo?.(entry.undo);
        }
        // The caret of the user's edit, when the focused input shows this value and its selection is empty.
        const input = step ? focusedInput(key) : null;
        const caret = at ?? (hasSelection(input) && input.selectionStart === input.selectionEnd && input.value === value ? input.selectionEnd : null);
        transact(() => {
            const { index, remove, insert } = diff(before, value, caret);
            if (remove) ytext.delete(index, remove);
            if (insert) ytext.insert(index, insert);
        }, step);
        last.set(key, value);
    }
    /**
     * Writes a value that is not the user's edit: no author (authorship.js), no undo step. The user's
     * earlier steps go: they would bring old text into the new value.
     */
    const fill = (key, value) => {
        ctx.unauthored(() => push(key, value, false));
        observed.get(key)?.undo?.clear();
        // A fill during a composition: the composition's changes start from the filled text.
        if (composing?.key === key && texts.has(key)) composing = { ...composing, ytext: texts.get(key), base: texts.get(key).toString(), deltas: [] };
    };

    const onTexts = (event) => {
        for (const key of event.keysChanged) {
            const ytext = texts.get(key);
            const mine = created.get(key);
            if (mine?.ytext !== ytext) created.delete(key);
            if (!ytext) continue;
            observe(key, ytext);
            if (event.transaction.origin === origin) continue;
            // Another member created the text at the same time, and that text won. The user's edit was
            // in the text that lost: it goes into this one.
            if (mine && mine.ytext !== ytext && last.has(key) && !waiting.has(key)) hold(key, mine.base);
            apply(key, null);
        }
    };
    texts.observe(onTexts);

    const onCompositionStart = (event) => {
        const key = ctx.textKeyOf(event.target);
        if (!key) return;
        // The base is the text that the input shows. When the room's text differs (a remote change
        // while the control was not alive), the changes from the base are not known.
        const ytext = texts.get(key);
        const base = event.target.value;
        composing = { key, input: event.target, ytext, base, deltas: base === ytext?.toString() ? [] : null };
    };
    const onCompositionEnd = (event) => {
        const state = composing;
        composing = null;
        if (!state) return;
        const { key, base, deltas } = state;
        const input = event.target;
        const current = texts.get(key)?.toString();
        // Only the user's own edit goes into the room's text: remote changes can have come during the
        // composition (deltas not empty, or null: not known), and the input does not show them. Then
        // the input gets the merged text, with the caret after the user's edit.
        const caret = hasSelection(input) && input.selectionStart === input.selectionEnd ? input.selectionEnd : null;
        // An edit that waits for the room's text has its own base, from before the composition (push).
        const held = waiting.has(key);
        const merged = current !== undefined && !held ? rebaseEdit(base, input.value, current, caret, deltas) : null;
        // The merge starts from the room's text: an adopt during the composition can have cleared last.
        if (merged) last.set(key, current);
        push(key, merged?.text ?? input.value, true, merged?.caret ?? (held ? caret : null));
        // The input shows the room's text again.
        if (input.value === texts.get(key)?.toString()) return;
        apply(key, null);
        if (merged && focusedInput(key) === input && hasSelection(input)) input.setSelectionRange(merged.caret, merged.caret);
    };
    // An input that loses the focus has no composition: a browser that sends no compositionend then must
    // not leave the key waiting.
    const onFocusOut = (event) => {
        if (composing?.input === event.target) onCompositionEnd(event);
    };
    document.addEventListener('compositionstart', onCompositionStart, true);
    document.addEventListener('compositionend', onCompositionEnd, true);
    document.addEventListener('focusout', onFocusOut, true);

    // Undo and redo in a synced text input revert the user's own changes only. The browser's own
    // undo is off there: a remote change sets the input's value, which ends the browser's history.
    // Other inputs keep the browser's undo.
    const run = (event, action) => {
        const input = event.target;
        const key = action && input.matches?.('input, textarea') ? ctx.textKeyOf(input) : null;
        // A field that the user cannot change (read-only, protected) keeps the browser's undo.
        const undo = key && !input.readOnly && !input.disabled && ctx.mayWrite(key) && observed.get(key)?.undo;
        if (!undo) return;
        event.preventDefault();
        if (composition()) return;
        // A change without an input event (a Markdown toolbar button) goes in first: it is the last step.
        if (input.value !== last.get(key)) push(key, input.value);
        undo[action]();
    };
    const onKeyDown = (event) => run(event, undoKeyOf(event));
    // The Edit menu and the context menu send no keydown. The browser offers them only while its own
    // history has a step, so this works only until the first remote change.
    const onBeforeInput = (event) => event.cancelable && run(event, HISTORY[event.inputType]);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('beforeinput', onBeforeInput, true);

    return {
        push,
        adopt(key, control) {
            left.delete(key);
            const ytext = texts.get(key);
            if (ytext) {
                observe(key, ytext);
                last.delete(key);
                apply(key, null);
            } else if (ctx.mayCreate(key)) {
                fill(key, ctx.readText(control));
            } else {
                last.set(key, ctx.readText(control));
            }
        },
        /** A text can change without an input event (a Markdown toolbar button). */
        check(key, control) {
            if (composition()?.key === key) return;
            const input = inputOf(scope, key);
            const current = input ? input.value : ctx.readText(control);
            if (texts.has(key)) {
                if (current !== last.get(key)) push(key, current);
            } else if (ctx.mayCreate(key)) {
                fill(key, current);
            }
        },
        equal: (key, control) => ctx.readText(control) === (texts.get(key)?.toString() ?? ctx.readText(control)),
        /**
         * The control left the form: its Y.Text has no observer and no undo until a control joins it. An
         * edit that waits stays: a new renderer can bring the control again (hold()).
         */
        forget(key) {
            left.delete(key);
            left.add(key);
            if (left.size > LEFT_MAX) left.delete(left.values().next().value);
            const entry = observed.get(key);
            if (!entry) return;
            entry.ytext.unobserve(entry.fn);
            entry.undo?.destroy();
            observed.delete(key);
        },
        /** For status(): the number of the user's own undo and redo steps of a text. */
        status(key) {
            const undo = observed.get(key)?.undo;
            return { steps: { undo: undo?.undoStack.length ?? 0, redo: undo?.redoStack.length ?? 0 } };
        },
        /** The user's steps of a text go (see clearUndo() in fields.js). */
        clearUndo(key) {
            observed.get(key)?.undo?.clear();
        },
        applyStored(key, control, value) {
            const text = typeof value === 'string' ? value : '';
            const input = inputOf(scope, key);
            if (input && input.value !== text) input.value = text;
            ctx.writeText(control, text);
            fill(key, text);
        },
        destroy() {
            texts.unobserve(onTexts);
            for (const key of [...waiting.keys()]) stopWaiting(key);
            created.clear();
            for (const { ytext, fn, undo } of observed.values()) {
                ytext.unobserve(fn);
                undo?.destroy();
            }
            observed.clear();
            document.removeEventListener('compositionstart', onCompositionStart, true);
            document.removeEventListener('compositionend', onCompositionEnd, true);
            document.removeEventListener('focusout', onFocusOut, true);
            document.removeEventListener('keydown', onKeyDown, true);
            document.removeEventListener('beforeinput', onBeforeInput, true);
        },
    };
}
