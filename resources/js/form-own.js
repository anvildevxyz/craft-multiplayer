// Field types of other plugins with their own binding (registry.js, fields.own()): the form binding
// runs the plugin's binder for each control, and releases it when the control leaves the form.

import * as Y from 'yjs';
import { SEP } from './policy.js';
import { ownBinderOf } from './registry.js';
import { boxOf } from './renderers.js';

/** The handler of the 'own' kind. ctx is the binding (fields.js). */
export function ownKind(ctx) {
    const { doc, controls, scope, origin } = ctx;
    // Each bound control: key → { cleanup (what binder.bind() returned), end (ends the binder's API) }.
    const owned = new Map();

    /** Runs the plugin's binder for a control. The API is the contract with other plugins: keep it stable. */
    function bind(key, control) {
        const binder = ownBinderOf(control.control.component);
        if (!binder) return;
        const name = `own${ctx.suffix}${SEP}${key}`;
        // A binder can still call read or write after its control is gone: a write would add a
        // deleted Matrix entry again. Each scan finds a new control object for the same key, so the
        // binder uses the control that the key has now, until forget() ends this binding.
        let bound = true;
        const live = () => {
            if (!bound || ctx.state.destroyed) return null;
            const current = controls.get(key);
            return current?.kind === 'own' && ctx.alive(current) ? current : null;
        };
        const api = {
            /** The control's path in the form, for example ['fields', 'location']. */
            path: [...control.path],
            /** The field's box in the page, or null while Craft draws it again. */
            element: () => boxOf(scope, key),
            Y,
            doc,
            /** The origin of this client's transactions: pass it to doc.transact(fn, origin). */
            origin,
            /** The field's own shared types in the room, one name for each field and scope. */
            text: () => doc.getText(name),
            map: () => doc.getMap(name),
            xmlFragment: () => doc.getXmlFragment(name),
            /**
             * True for the one client that fills an empty shared type from its form value. Never when
             * the field is protected for this user: the other members would drop the update.
             */
            mayCreate: () => ctx.mayCreate(key),
            /** True when the field is protected for this user: the binder must not write to the room. */
            readOnly: () => !ctx.mayWrite(key),
            /** The field's value in Craft's form. */
            read: () => {
                const current = live();
                return current ? ctx.read(current)?.value : undefined;
            },
            /** Sets the field's value in Craft's form, which autosaves it. */
            write: (value) => {
                const current = live();
                if (current) ctx.write(current, { ...(ctx.read(current) ?? {}), value });
            },
        };
        let cleanup = null;
        try {
            cleanup = binder.bind(api) ?? null;
        } catch (error) {
            console.warn('[multiplayer] The binder of', control.control.component, 'failed:', error);
        }
        owned.set(key, { cleanup, end: () => (bound = false) });
    }

    /** Calls the cleanup of a control's binder, if a binder holds the control. */
    function forget(key) {
        if (!owned.has(key)) return;
        const { cleanup, end } = owned.get(key);
        owned.delete(key);
        end();
        try {
            if (typeof cleanup === 'function') cleanup();
            else cleanup?.destroy?.();
        } catch (error) {
            console.warn('[multiplayer] A binder cleanup failed:', error);
        }
    }

    return {
        adopt: bind,
        forget,
        // The binder syncs the control: the poll has nothing to do, and Yjs is the binder's business.
        check() {},
        equal: () => true,
        destroy() {
            for (const key of [...owned.keys()]) forget(key);
        },
    };
}
