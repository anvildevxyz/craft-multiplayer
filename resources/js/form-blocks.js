// Matrix fields in inline view: the order, type and status of their entries ('form-blocks', blocks.js).
// Each Matrix field has a model: one Y.Map for each entry, with its type, status and order key. Adds,
// deletes and moves of different users merge. A remote change is applied with a server refresh of the
// field, which draws new entries.

import * as Y from 'yjs';
import { buildValue, writeLocal, writerOf } from './blocks.js';
import { setIn, unflatten } from './leaves.js';
import { SEP } from './policy.js';
import { boxOf } from './renderers.js';

/** The shape of a Matrix value: which keys each entry has. An entry gets its fields after a refresh. */
function blocksShape(value) {
    return JSON.stringify(Object.entries(value?.entries ?? {}).map(([uid, entry]) => [uid, Object.keys(entry ?? {}).sort()]));
}

/** The structure of a Matrix value in inline view: the order, type and status of its entries. */
function blocksSignature(value) {
    const entries = value?.entries ?? {};
    const order = value?.sortOrder ?? Object.keys(entries);
    return JSON.stringify(order.map((uid) => [uid, entries[uid]?.type ?? null, entries[uid]?.enabled ?? true, entries[uid]?.enabledForSite ?? true]));
}

const uidsOf = (value) => new Set(value?.sortOrder ?? Object.keys(value?.entries ?? {}));
const blocksState = (value) => blocksSignature(value) + blocksShape(value);

/** The handler of the 'blocks' kind. ctx is the binding (fields.js). */
export function blocksKind(ctx) {
    const { doc, texts, values, controls, last, scope, origin } = ctx;
    const blockModels = doc.getMap(`form-blocks${ctx.suffix}`);
    // The uids of each Matrix field after its last sync. Only those can be deleted (blocks.js).
    const seenUids = new Map();
    // The block the user last acted on, for each Matrix field: the hint for writeLocal (blocks.js).
    const blockHints = new Map();

    /** The uid of the Matrix block around an element: the nearest box with the controls of one entry. */
    function blockUidOf(key, control, target) {
        const box = boxOf(scope, key);
        if (!box?.contains(target)) return null;
        const prefix = JSON.stringify([...control.path, 'entries']).slice(0, -1) + ',';
        for (let el = target; el && el !== box; el = el.parentElement) {
            const uids = new Set();
            for (const inner of el.querySelectorAll('[data-ui-control-path]')) {
                const path = inner.dataset.uiControlPath;
                if (path.startsWith(prefix)) uids.add(JSON.parse(path)[control.path.length + 1]);
                if (uids.size > 1) return null;
            }
            if (uids.size === 1) return [...uids][0];
        }
        return null;
    }

    /**
     * Deletes the texts and the leaves of the fields of a deleted entry from the room: nothing reads them
     * again, and the room's document would grow with each deleted entry. Not the keys of a field that
     * is protected for this user: the other members drop an update that changes one (guard.js). Call it
     * in a transaction.
     */
    function dropEntry(control, uid) {
        const prefix = JSON.stringify([...control.path, 'entries', uid]).slice(0, -1) + ',';
        const mine = (key) => key.startsWith(prefix) && ctx.mayWrite(key);
        for (const key of [...texts.keys()]) if (mine(key)) texts.delete(key);
        for (const name of [...values.keys()]) if (mine(name.split(SEP)[0])) values.delete(name);
    }

    function push(key, control) {
        if (!ctx.mayWrite(key)) return;
        const value = ctx.readTree(control);
        if (!value) return;
        const state = blocksState(value);
        if (state === last.get(key)) return;
        let model = blockModels.get(key);
        // One client of the scope makes the model; the others wait for it.
        if (!(model instanceof Y.Map) && !ctx.mayCreate(key)) return;
        doc.transact(() => {
            if (!(model instanceof Y.Map)) {
                model = new Y.Map();
                blockModels.set(key, model);
            }
            const before = new Set(model.keys());
            writeLocal(model, value, seenUids.get(key) ?? new Set(), blockHints.get(key) ?? null);
            for (const uid of before) if (!model.has(uid)) dropEntry(control, uid);
        }, origin);
        // Only after the write: if it fails, the next poll tries again.
        last.set(key, state);
        seenUids.set(key, uidsOf(value));
        blockHints.delete(key);
    }

    /**
     * The title and fields of a Matrix entry, built from the live values of its controls in Yjs. An
     * entry can arrive without them, when the client that added it sent it before the server refresh.
     */
    function liveEntry(control, uid) {
        const base = [...control.path, 'entries', uid];
        const prefix = JSON.stringify(base).slice(0, -1) + ',';
        const out = {};
        // Any member writes the keys and the leaves of the room: one that is not JSON is left out, and
        // the entry gets its other fields.
        const put = (key, read) => {
            try {
                setIn(out, JSON.parse(key).slice(base.length), read());
            } catch {}
        };
        for (const [key, ytext] of texts) if (key.startsWith(prefix)) put(key, () => ytext.toString());
        const keys = new Set();
        for (const name of values.keys()) {
            const key = name.split(SEP)[0];
            if (key.startsWith(prefix)) keys.add(key);
        }
        for (const key of keys) put(key, () => unflatten(ctx.leavesOf(key)).value);
        return out;
    }

    /** Gives an entry without fields the live fields from Yjs. Returns null if there are none. */
    function completeEntry(control, uid, entry) {
        if (entry?.fields) return entry;
        const live = liveEntry(control, uid);
        if (!live.fields) return null;
        return { ...entry, title: entry?.title ?? live.title ?? null, fields: live.fields };
    }

    /**
     * An entry from the room without the fields that the form must not take (policy.js): the fields
     * that are hidden for this user (the server does not draw them, and the form must not hold their
     * content either), and the fields of the entry's first values (`v`, blocks.js) that are protected
     * for the member who wrote them. The UpdateGuard counts `v` as a change of the Matrix field, not of
     * the fields in it. The form's own entries with fields need neither (an entry without fields gets
     * them from the room: completeEntry).
     */
    function withoutBlocked(control, uid, entry, model) {
        if (!entry) return entry;
        const author = writerOf(model.get(uid), 'v');
        const authorProtects = author === undefined ? null : ctx.protectsFor(author);
        if (!ctx.hidesAny() && !authorProtects) return entry;
        const blocked = (path) => ctx.hides(path) || Boolean(authorProtects?.(path));
        const prune = (value, path) => {
            if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
            const out = {};
            for (const [name, inner] of Object.entries(value)) {
                const at = [...path, name];
                if (!blocked(at)) out[name] = prune(inner, at);
            }
            return out;
        };
        // Also the entry's own attributes: a hidden Title is `….entries.*.title`.
        return prune(entry, [...control.path, 'entries', uid]);
    }

    /** An entry without fields cannot take the values of its controls: true if Yjs knows them. */
    const hasIncomplete = (control, value) => Object.entries(value?.entries ?? {}).some(([uid, entry]) => !entry?.fields && completeEntry(control, uid, entry));

    /**
     * Shows the model in the form. A local change that the poll did not send yet goes first (push), so
     * that it is not lost; when a control joins, Yjs wins and nothing is sent first.
     */
    function apply(key, { push: pushFirst = true } = {}) {
        const control = controls.get(key);
        const model = blockModels.get(key);
        if (!control || !(model instanceof Y.Map)) return;
        if (pushFirst) push(key, control);
        const local = ctx.readTree(control);
        const next = buildValue(model, local, (uid, entry) => {
            const complete = completeEntry(control, uid, entry) ?? entry;
            return local?.entries?.[uid]?.fields ? complete : withoutBlocked(control, uid, complete, model);
        });
        seenUids.set(key, uidsOf(next));
        if (blocksSignature(local) === blocksSignature(next) && !hasIncomplete(control, local)) {
            last.set(key, blocksState(local));
            return;
        }
        last.set(key, blocksState(next));
        try {
            control.renderer.exposed.setValues([{ path: control.path, value: next, refreshable: true }]);
        } catch (error) {
            console.warn('[multiplayer] Cannot update', control.path.join('.'), error);
        }
    }

    const onBlocks = (events, transaction) => {
        if (transaction.origin === origin) return;
        const keys = new Set();
        for (const event of events) {
            if (event.target === blockModels) for (const key of event.keysChanged) keys.add(key);
            else if (event.path.length) keys.add(event.path[0]);
        }
        for (const key of keys) if (controls.get(key)?.kind === 'blocks') ctx.safely(key, () => apply(key));
    };
    blockModels.observeDeep(onBlocks);

    const onActivity = (event) => {
        for (const [key, control] of controls) {
            if (control.kind !== 'blocks') continue;
            const uid = blockUidOf(key, control, event.target);
            if (uid) blockHints.set(key, uid);
        }
    };
    document.addEventListener('pointerdown', onActivity, true);
    document.addEventListener('keydown', onActivity, true);

    return {
        adopt(key, control) {
            if (blockModels.get(key) instanceof Y.Map) apply(key, { push: false });
            else push(key, control);
        },
        check(key, control) {
            push(key, control);
            if (hasIncomplete(control, ctx.readTree(control))) apply(key);
        },
        equal: (key, control) => !(blockModels.get(key) instanceof Y.Map) || blocksSignature(ctx.readTree(control)) === blocksSignature(buildValue(blockModels.get(key), null)),
        read: (control) => ({ value: ctx.readTree(control) }),
        forget(key) {
            seenUids.delete(key);
            blockHints.delete(key);
        },
        destroy() {
            blockModels.unobserveDeep(onBlocks);
            document.removeEventListener('pointerdown', onActivity, true);
            document.removeEventListener('keydown', onActivity, true);
        },
    };
}
