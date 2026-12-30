// Value controls of the form binding (all fields that are not text, blocks, cards or own): the value
// is split into leaves in 'form-values' (leaves.js). The last writer wins for each leaf, so two users
// can change different parts of one value at the same time. A clear or a replace of the whole value
// wins over a part edit, and a row delete wins over a cell edit in that row.

import { flatten, sameValue, unflatten } from './leaves.js';
import { SEP } from './policy.js';

/** The handler of the 'value' kind. ctx is the binding (fields.js). */
export function valueKind(ctx) {
    const { doc, values, controls, last, origin } = ctx;

    // The Slug controls that wait for a stored value (an outside change): key → the end of the wait.
    // Craft makes the slug again from the title at each change of the title, on each page, until the
    // user changes the slug. A stored slug is a slug that somebody chose, so the write of it also ends
    // the generation on this page (the control's prop `autoGenerate`), as a reload of the page does.
    const awaited = new Map();
    const AWAIT = 30000;
    const STOP = { autoGenerate: false };
    const generates = (control) => {
        const { component, props } = control.control ?? {};
        return component === 'craft:slug' && Boolean(props?.source) && props.autoGenerate !== false;
    };
    /** The extra props for the next write of a control: STOP one time for a control that waits, else null. */
    const stopProps = (key) => {
        const until = awaited.get(key);
        awaited.delete(key);
        return until !== undefined && until > Date.now() ? STOP : null;
    };

    function push(key, control) {
        if (!ctx.mayWrite(key)) return;
        const before = last.get(key) ?? new Map();
        const leaves = flatten(ctx.read(control), before);
        if (!sameValue(leaves, before)) {
            doc.transact(() => {
                for (const [path, json] of leaves) if (before.get(path) !== json) values.set(key + SEP + path, json);
                for (const path of before.keys()) if (!leaves.has(path)) values.delete(key + SEP + path);
            }, origin);
        }
        last.set(key, leaves);
    }

    function apply(key) {
        const control = controls.get(key);
        if (!control || control.kind !== 'value' || !ctx.alive(control)) return;
        // A local change that the poll did not send yet goes first, so that it is not lost.
        push(key, control);
        const remote = ctx.leavesOf(key);
        if (!remote.size) return;
        const stop = stopProps(key);
        if (!stop && sameValue(flatten(ctx.read(control)), remote)) {
            last.set(key, remote);
            return;
        }
        ctx.write(control, unflatten(remote), stop);
        // The renderer can normalize a value. Keep its form, so that the next check sends only real
        // changes. Only a change of leaf values counts as the renderer's form: a read that has other
        // rows or another generation (the renderer did not draw the value yet) compares with Yjs at the
        // next check.
        const after = flatten(ctx.read(control), remote);
        const sameIds = [...after.keys()].every((k) => remote.has(k)) && [...remote.keys()].every((k) => after.has(k));
        last.set(key, sameIds && !sameValue(after, remote) ? after : remote);
    }

    const onValues = (event, transaction) => {
        if (transaction.origin === origin) return;
        const keys = new Set([...event.keysChanged].map((name) => name.split(SEP)[0]));
        for (const key of keys) ctx.safely(key, () => apply(key));
    };
    values.observe(onValues);

    return {
        adopt(key, control) {
            const remote = ctx.leavesOf(key);
            if (remote.size) {
                last.set(key, flatten(ctx.read(control), remote));
                apply(key);
            } else {
                push(key, control);
            }
        },
        check: push,
        equal: (key, control) => sameValue(flatten(ctx.read(control)), ctx.leavesOf(key)),
        applyStored(key, control, value) {
            ctx.write(control, { ...(ctx.read(control) ?? {}), value }, stopProps(key));
        },
        /** A stored value of the control comes soon (fields.js expectStored()). */
        expectStored(key, control) {
            if (generates(control)) awaited.set(key, Date.now() + AWAIT);
        },
        forget(key) {
            awaited.delete(key);
        },
        destroy() {
            values.unobserve(onValues);
        },
    };
}
