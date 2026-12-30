// Live values and presence for every field that is not a CKEditor field.
//
// The binding uses only the API that Craft's UiRenderer exposes (renderers.js). So it works for every
// control that keeps its value in the form's tree, also the fields inside Matrix blocks and Content
// Blocks. writeValue updates the input and marks the field for autosave.
//
// Kinds of controls, and how they sync. Each kind has one handler: { adopt, check, equal, read?,
// applyStored?, status?, forget?, destroy }, and some have more members for one caller (cards: rebase).
//   text    Title, Plain Text, Email, JSON, Markdown: a Y.Text per field (form-text.js).
//   value   all other fields: the value is split into leaves (form-values.js, leaves.js).
//   blocks  Matrix in inline view: the order, type and status of its entries (form-blocks.js).
//   cards   Matrix in cards view, Addresses: the IDs of the entries and a change token (form-cards.js).
//   own     field types of other plugins with their own binder (form-own.js).
//
// Presence: the focused field of each user gets an outline with a name tag (form-presence.js).

import { getAt } from './leaves.js';
import { boxOf, findControls, keyOf, PAGE_SCOPE, setReadOnly } from './renderers.js';
import { textKind } from './form-text.js';
import { valueKind } from './form-values.js';
import { blocksKind } from './form-blocks.js';
import { cardsKind } from './form-cards.js';
import { ownKind } from './form-own.js';
import { formPresence } from './form-presence.js';
import { fieldKey, protectionOf, SEP } from './policy.js';

// Values can also change without an input event (an element select modal, a date picker).
const POLL = 400;
// The modes in which Craft draws a control that the user cannot change.
const CRAFT_READ_ONLY = new Set(['readOnly', 'disabled']);

export function bindForm(session, { origin, scope = PAGE_SCOPE }) {
    const { doc, awareness } = session;
    const onPage = scope.id === 'page';
    // A slideout has maps of its own: its scope ID is the suffix.
    const suffix = onPage ? '' : `@${scope.id}`;
    // The UpdateGuard (guard.js) reads these root names: change it with them.
    const values = doc.getMap(`form-values${suffix}`);
    const controls = new Map();
    // What Yjs last knew of each control: the string of a text, the leaves of a value, the signature
    // of a structure.
    const last = new Map();
    // joined: start() adopted the controls that were there at the join; later controls are not at the join.
    const state = { started: false, joined: false, destroyed: false };

    const read = (control) => {
        try {
            return control.renderer.exposed.readValue(control.path);
        } catch {
            return null;
        }
    };
    const readText = (control) => {
        const value = read(control)?.value;
        return typeof value === 'string' ? value : '';
    };
    const readTree = (control) => {
        try {
            return getAt(control.renderer.exposed.currentValues(), control.path);
        } catch {
            return undefined;
        }
    };
    /**
     * False when the control is gone, for example in a deleted Matrix block. The parent of its value
     * must exist too: after a block is deleted, its controls stay until the server sends the new
     * layout, and a write to them would add the deleted entry again.
     */
    const alive = (control, trees = new Map()) => {
        try {
            if (control.kind === 'cards') return !!boxOf(scope, keyOf(control.path));
            if (!trees.has(control.renderer)) trees.set(control.renderer, control.renderer.exposed.currentValues());
            const parent = control.path.length > 1 ? getAt(trees.get(control.renderer), control.path.slice(0, -1)) : trees.get(control.renderer);
            if (parent == null || typeof parent !== 'object') return false;
            if (control.kind === 'blocks') return getAt(trees.get(control.renderer), control.path) !== undefined;
            return control.renderer.exposed.readValue(control.path) !== null;
        } catch {
            return false;
        }
    };
    /**
     * Writes a remote text. setValue updates the input and autosave, but it does not ask the server
     * for a new field layout: a reactive field (in a Matrix block) would do that on every keystroke.
     */
    const writeText = (control, text) => {
        try {
            control.renderer.exposed.setValue(control.path, text);
        } catch (error) {
            console.warn('[multiplayer] Cannot set', control.path.join('.'), error);
        }
    };
    /**
     * Writes a value into a value control. Craft merges every prop of a write into the control, and
     * draws some props as HTML. So only the props that the control reads with its value (`valueProps`)
     * pass: a write must not change the control's other props (the columns of a Table). `extra` are
     * props that the binding itself sets with the value (form-values.js: the end of a slug's generation).
     */
    const write = (control, next, extra = null) => {
        try {
            const names = (control.control?.valueProps ?? []).filter((name) => next.props && Object.hasOwn(next.props, name));
            const props = { ...Object.fromEntries(names.map((name) => [name, next.props[name]])), ...extra };
            const own = Object.keys(props).length ? { value: next.value, props } : { value: next.value };
            const ok = control.renderer.exposed.writeValue(control.path, own);
            if (!ok) control.renderer.exposed.setValue(control.path, next.value);
        } catch (error) {
            console.warn('[multiplayer] Cannot set', control.path.join('.'), error);
        }
    };
    /** The leaves of a value control in Yjs. */
    const leavesOf = (key) => {
        const prefix = key + SEP;
        const out = new Map();
        for (const [name, json] of values) if (name.startsWith(prefix)) out.set(name.slice(prefix.length), json);
        return out;
    };
    /** The key of the nearest control around an element that the binding knows. */
    const controlKeyOf = (target) => {
        if (!target?.closest || !scope.contains(target)) return null;
        for (let box = target.closest('[data-ui-control-path]'); box; box = box.parentElement?.closest('[data-ui-control-path]')) {
            if (controls.has(box.dataset.uiControlPath)) return box.dataset.uiControlPath;
        }
        return null;
    };
    const textKeyOf = (target) => {
        const key = controlKeyOf(target);
        return key && controls.get(key).kind === 'text' ? key : null;
    };

    // The controls that failed: each one warns once, until it works again.
    const failed = new Set();
    // The controls whose join failed: they are out of `controls`, and check() tries them again.
    const broken = new Map();
    /** A broken control that is gone: nothing tries it again, and its next failure warns again. */
    const forgetBroken = (key) => {
        broken.delete(key);
        failed.delete(key);
    };
    /**
     * Runs fn for the control of a key. One control that fails (a broken value in the room) must not
     * stop the others: the error is a warning. Returns false when fn failed.
     */
    const safely = (key, fn) => {
        try {
            fn();
            failed.delete(key);
            return true;
        } catch (error) {
            if (!failed.has(key)) console.warn('[multiplayer] Cannot sync', controls.get(key)?.path.join('.') ?? key, error);
            failed.add(key);
            return false;
        }
    };

    /** The field key of a control (policy.js): its scope and path. */
    const fieldKeyOf = (key) => fieldKey(scope.id, controls.get(key)?.path ?? JSON.parse(key));

    // What the kind handlers share.
    const ctx = {
        session,
        doc,
        awareness,
        scope,
        origin,
        onPage,
        suffix,
        values,
        texts: doc.getMap(`form-text${suffix}`),
        structures: doc.getMap(`form-structure${suffix}`),
        controls,
        last,
        state,
        /**
         * May this client create the shared type of a field that Yjs lacks? Only one client of a scope
         * may (awareness.mayFill, through session.fills): for a field at the join the seed, for a later
         * field the scope's leader among the members who may change it. A field is at the join during
         * start(), and when its path was on the page at the join (session.joinFields, the same list as
         * for the CKEditor fields). Never for a field that is protected for this user.
         */
        mayCreate: (key) => {
            if (!ctx.mayWrite(key)) return false;
            const atJoin = !state.joined || session.joinFields?.has(fieldKeyOf(key)) === true;
            if (session.fills) return session.fills(onPage ? null : scope.id, fieldKeyOf(key), atJoin);
            return awareness.mayFill(onPage ? null : scope.id, { atJoin });
        },
        /**
         * May this client write the control's value into the room? Not when the field is protected for
         * its user (policy.js): the others would drop the update. It still shows the room's value.
         */
        mayWrite: (key) => !session.protects?.(fieldKeyOf(key)),
        /** Is the field at this path hidden for this client's user (policy.js)? Its content stays out of the form. */
        hides: (path) => session.protects?.(fieldKey(scope.id, path)) === 'hidden',
        /** Is any field hidden for this client's user? */
        hidesAny: () => Boolean(session.hidesAny?.()),
        /**
         * For the user of a Yjs client: (path) => true when the field is protected for them, or null
         * when nothing is protected for them or the client is not known (transport.js).
         */
        protectsFor(client) {
            const policy = session.transport?.policyOfClient?.(client);
            if (!policy || !Object.keys(policy).length) return null;
            return (path) => Boolean(protectionOf(policy, fieldKey(scope.id, path)));
        },
        read,
        readText,
        readTree,
        alive,
        write,
        writeText,
        leavesOf,
        controlKeyOf,
        textKeyOf,
        safely,
        scheduleRender: () => presence.scheduleRender(),
        /** Runs fn: its writes are stored content, with no author (authorship.js). */
        unauthored: (fn) => (session.authorship ? session.authorship.unauthored(fn) : fn()),
        // An undo of another member's deleted text gives it back as that member's (authorship.js).
        trackUndo: (manager) => session.authorship?.trackUndo(manager),
    };
    const kinds = {
        text: textKind(ctx),
        value: valueKind(ctx),
        blocks: blocksKind(ctx),
        cards: cardsKind(ctx),
        own: ownKind(ctx),
    };
    const presence = formPresence(ctx);

    /** Sends local changes that came without an input event. */
    function check() {
        if (!state.started || state.destroyed) return;
        const trees = new Map();
        for (const [key, control] of [...broken]) {
            if (!alive(control, trees)) {
                forgetBroken(key);
                continue;
            }
            controls.set(key, control);
            adopt(key, control);
        }
        for (const [key, control] of controls) {
            safely(key, () => {
                if (alive(control, trees)) kinds[control.kind].check(key, control);
                else dropControl(key);
            });
        }
    }

    const onInput = (event) => {
        if (!state.started) return;
        const key = textKeyOf(event.target);
        if (key && event.target.matches('input, textarea')) {
            if (event.isComposing) return;
            kinds.text.push(key, event.target.value);
            presence.updateLocal(event.target);
        }
        setTimeout(check, 0);
    };
    const onChange = () => setTimeout(check, 0);

    document.addEventListener('input', onInput, true);
    document.addEventListener('change', onChange, true);
    document.addEventListener('click', onChange, true);
    const poll = setInterval(check, POLL);

    // The boxes that markProtected() made read-only: destroy() opens them again, because the user
    // edits alone after the session and the page stays.
    const protectedBoxes = new Set();
    /**
     * Makes a protected field read-only when Craft shows it editable. Craft draws a field that a
     * condition makes read-only in read-only mode already. But the server's paths do not name the entry
     * type, so a field of the same handle in another entry type (or slideout) can be protected too.
     */
    function markProtected() {
        for (const box of protectedBoxes) if (!box.isConnected) protectedBoxes.delete(box);
        // Also the controls whose join failed: Craft can show them editable.
        for (const [key, control] of [...controls, ...broken]) {
            if (CRAFT_READ_ONLY.has(control.control?.mode) || ctx.mayWrite(key)) continue;
            const box = boxOf(scope, key);
            if (!box) continue;
            setReadOnly(box, 'protected', true);
            protectedBoxes.add(box);
        }
    }

    /**
     * Finds the controls on the page. New ones are filled from Yjs, or fill Yjs when it lacks them. Not
     * before start(): a control joins the room only when the page knows the room's content.
     */
    function scan() {
        if (!state.started || state.destroyed) return;
        const found = findControls(scope);
        for (const [key, control] of found) {
            const known = controls.get(key);
            controls.set(key, control);
            // A plugin can register its field type after the first scan: the kind of the control changes.
            if (!known || known.renderer !== control.renderer || known.kind !== control.kind) adopt(key, control);
        }
        for (const key of [...controls.keys()]) if (!found.has(key)) dropControl(key);
        for (const key of [...broken.keys()]) if (!found.has(key)) forgetBroken(key);
        markProtected();
    }

    /**
     * Removes a control from the binding, with what the binding keeps for its key, and releases a
     * plugin's binder of it. A form with Matrix blocks that come and go would else keep the data of
     * every block that it had.
     */
    function dropControl(key) {
        controls.delete(key);
        last.delete(key);
        failed.delete(key);
        for (const kind of Object.values(kinds)) kind.forget?.(key);
    }

    /**
     * Joins a control to the room: Yjs wins when it has the field, else the local value fills it. A
     * control that fails leaves the binding until a check joins it (`broken`): its page value must not
     * go over the room's value.
     */
    function adopt(key, control) {
        broken.delete(key);
        const joined = safely(key, () => {
            // A control that a plugin's binder held before (its kind or renderer changed).
            kinds.own.forget(key);
            kinds[control.kind].adopt(key, control);
        });
        if (joined) return;
        // The next join starts again: a value control then sends its whole value.
        dropControl(key);
        broken.set(key, control);
        // Each check joins the control again: it must warn only one time.
        failed.add(key);
    }

    function start() {
        state.started = true;
        kinds.cards.start();
        for (const [key, control] of findControls(scope)) {
            controls.set(key, control);
            adopt(key, control);
        }
        state.joined = true;
        markProtected();
    }

    return {
        start,
        scan,
        check,
        /** The Y.Text of a text control, by its field key (policy.js), or null. */
        textOf(key) {
            for (const name of controls.keys()) if (fieldKeyOf(name) === key) return ctx.texts.get(name) ?? null;
            return null;
        },
        /** The control of a path, or null. */
        control: (path) => controls.get(keyOf(path)) ?? null,
        /** The paths of the form's controls. */
        paths: () => [...controls.values()].map((control) => control.path),
        rebaseCards: (cards) => kinds.cards.rebase(cards),
        pauseCards: (ms) => kinds.cards.pause(ms),
        /**
         * Writes stored values (after a change from outside the room) into the form and sends them to
         * the room. Text and value controls only: the others come back in `skipped`.
         */
        applyStored(entries) {
            const applied = [];
            const skipped = [];
            for (const { path, value } of entries) {
                const key = keyOf(path);
                const control = controls.get(key);
                const kind = control && kinds[control.kind];
                if (!control || !alive(control) || !kind.applyStored) {
                    skipped.push(path);
                    continue;
                }
                kind.applyStored(key, control, value);
                applied.push(path);
            }
            // A value control's stored value is only in the form: this check sends it to the room, sooner
            // than the poll. Not at once: the renderer can normalize the value on Vue's next tick.
            setTimeout(check, 50);
            return { applied, skipped };
        },
        /**
         * The stored values of these paths come to this form soon, from this page's load or from the
         * room. Every page does this for the paths of an outside change (form-values.js: a slug that
         * Craft generates from the title).
         */
        expectStored(paths) {
            for (const path of paths) {
                const control = controls.get(keyOf(path));
                if (control?.kind === 'value') kinds.value.expectStored(keyOf(path), control);
            }
        },
        /**
         * Removes the user's undo steps of the text controls at some paths. Every page does this for the
         * paths of an outside change: a step from before would bring old text into the stored value.
         */
        clearUndo(paths) {
            for (const path of paths) kinds.text.clearUndo(keyOf(path));
        },
        /**
         * The current owner IDs of the form's card lists. In a live entry, a list belongs to the user's
         * provisional draft as soon as Craft makes it, before the page props show that draft.
         */
        cardOwners: () =>
            [...controls.values()]
                .filter((control) => control.kind === 'cards')
                .map((control) => control.control?.props?.manager?.ownerId)
                .filter(Boolean)
                .map(String),
        read: (path) => {
            const key = keyOf(path);
            const control = controls.get(key);
            // A kind without its own read gives the renderer's value.
            return control ? (kinds[control.kind].read ?? read)(control, key) : null;
        },
        /** Each control with its kind and whether the form equals Yjs (CraftMultiplayer.status()). */
        status() {
            return [...controls].map(([key, control]) => ({
                key,
                kind: control.kind,
                equal: kinds[control.kind].equal(key, control),
                // More data of the kind: only a text has some, its undo steps.
                ...kinds[control.kind].status?.(key),
            }));
        },
        destroy() {
            state.destroyed = true;
            clearInterval(poll);
            for (const kind of Object.values(kinds)) kind.destroy();
            presence.destroy();
            document.removeEventListener('input', onInput, true);
            document.removeEventListener('change', onChange, true);
            document.removeEventListener('click', onChange, true);
            for (const box of protectedBoxes) setReadOnly(box, 'protected', false);
            protectedBoxes.clear();
        },
    };
}
