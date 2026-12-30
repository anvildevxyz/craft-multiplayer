// Craft's element forms in the page: the UiRenderer components, their controls, and the scopes.
//
// Craft 6 renders an element form with a Vue component, UiRenderer. It keeps all values in one tree,
// addressed by paths such as ['title'] or ['fields', 'subtitle'], and it exposes readValue(path),
// writeValue(path, { value, props }) and setValues([...]).

import { isTextComponent, ownBinderOf } from './registry.js';

// The slug is not text: Craft can generate it from the title on every client at the same time, and
// two equal inserts into a Y.Text would double the text.
const TEXT = new Set(['craft:text', 'craft:textarea', 'craft:markdown']);
// Fields with their own binding.
const OWN = /^ckeditor:/;
const BLOCKS = 'craft:nested-element-blocks';
const CARDS = 'craft:nested-elements';

// Overlays with their own element form: a slideout of a nested entry, a dialog.
const OVERLAY = '.slideout-panel, .slideout, .slideout-container, craft-dialog';

/**
 * A scope: one element form on the page, with its own Yjs maps. The page scope is the main form; a
 * slideout scope is the form of a nested entry in a slideout ('element:{id}'). The paths of two forms
 * are the same (['title']), so each scope keeps its values apart.
 */
export const PAGE_SCOPE = {
    id: 'page',
    contains: (el) => !el.closest(OVERLAY),
    root: () => document,
};

export function slideoutScope(panel, elementId) {
    return {
        id: `element:${elementId}`,
        panel,
        contains: (el) => panel.contains(el),
        root: () => panel,
    };
}

export const keyOf = (path) => JSON.stringify(path);

/** Finds the UiRenderer components of a scope's element form (content and sidebar). */
function findRenderers(scope) {
    const root = document.getElementById('app')?._vnode?.component;
    if (!root) return [];
    const found = [];
    const seen = new WeakSet();
    const visit = (instance) => {
        if (!instance || seen.has(instance)) return;
        seen.add(instance);
        if (instance.type?.__name === 'UiRenderer' && instance.exposed?.readValue) {
            const el = instance.subTree?.el;
            const host = el?.nodeType === 1 ? el : el?.parentElement;
            if (host && scope.contains(host)) found.push(instance);
        }
        const walk = (vnode) => {
            if (!vnode || typeof vnode !== 'object') return;
            if (vnode.component) visit(vnode.component);
            if (Array.isArray(vnode.children)) vnode.children.forEach(walk);
            if (vnode.suspense) walk(vnode.suspense.activeBranch);
        };
        walk(instance.subTree);
    };
    visit(root);
    return found;
}

/**
 * All syncable controls of a renderer, also inside Matrix blocks and Content Blocks. A cards view is
 * synced only on the page: its list reload uses Craft's broadcast channel, which knows no scopes.
 */
function controlsOf(renderer, into, { cards = true } = {}) {
    const walk = (nodes) => {
        for (const node of nodes ?? []) {
            const control = node.control;
            if (control?.path && !OWN.test(control.component ?? '')) {
                const key = keyOf(control.path);
                if (ownBinderOf(control.component)) {
                    // A field type of another plugin with its own binding (registry.js).
                    into.set(key, { path: control.path, kind: 'own', renderer, control });
                } else if (control.component === BLOCKS) {
                    into.set(key, { path: control.path, kind: 'blocks', renderer, control });
                    for (const ui of control.uis ?? []) walk(ui.nodes);
                } else if (control.component === CARDS) {
                    if (cards) into.set(key, { path: control.path, kind: 'cards', renderer, control });
                } else if (control.writable) {
                    // A writable control is one value, also when it draws its parts as own controls
                    // (the cells of a Table): the leaf split merges its parts.
                    const text = TEXT.has(control.component) || isTextComponent(control.component);
                    into.set(key, { path: control.path, kind: text ? 'text' : 'value', renderer, control });
                } else {
                    // A container without its own value (a Content Block): its fields sync on their own.
                    for (const ui of control.uis ?? []) walk(ui.nodes);
                }
            }
            walk(node.children);
        }
    };
    walk(renderer.props?.payload?.nodes);
}

/** The syncable controls of a scope's form: key → { path, kind, renderer, control }. */
export function findControls(scope) {
    const found = new Map();
    for (const renderer of findRenderers(scope)) controlsOf(renderer, found, { cards: scope.id === 'page' });
    return found;
}

/**
 * Makes a control's box read-only (inert) for a reason ('protected', 'lock'), or takes the reason away.
 * The box is inert while it has a reason, or when it was inert before the first reason.
 */
export function setReadOnly(box, reason, on) {
    if (!readOnly.has(box)) readOnly.set(box, { before: box.inert === true, reasons: new Set() });
    const entry = readOnly.get(box);
    if (on) entry.reasons.add(reason);
    else entry.reasons.delete(reason);
    box.inert = entry.before || entry.reasons.size > 0;
}
const readOnly = new WeakMap();

/**
 * The label of a control's field, as the page shows it, or the last part of its path: the box's own
 * label, else the label of its field when the box is the field's first control (not a part of an
 * outer field, such as a Content Block).
 */
export function labelOf(box, path) {
    const label = box?.querySelector?.('label, legend')?.textContent || fieldOf(box)?.getAttribute('label');
    return label?.trim() || String(path.at(-1));
}

/** The field box (`craft-field`) of a control, when the control is its first one; else null. */
export function fieldOf(box) {
    const field = box?.closest?.('craft-field');
    return field?.querySelector?.('[data-ui-control-path]') === box ? field : null;
}

/** The DOM box of a control in a scope. The key can come from another member's awareness state. */
export function boxOf(scope, key) {
    for (const el of scope.root().querySelectorAll(`[data-ui-control-path="${CSS.escape(key)}"]`)) {
        if (scope.contains(el)) return el;
    }
    return null;
}

/** The text input or textarea of a text control. */
export const inputOf = (scope, key) => boxOf(scope, key)?.querySelector('input:not([type=hidden]), textarea') ?? null;

/** The nearest ancestor of an element that scrolls, or null (the window scrolls it). */
function scrollerOf(el) {
    for (let node = el.parentElement; node && node !== document.body; node = node.parentElement) {
        const { overflowY } = getComputedStyle(node);
        if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight) return node;
    }
    return null;
}

/** The rect of the box that scrolls an element: its scroller, or the window. */
export const viewOf = (el) => scrollerOf(el)?.getBoundingClientRect() ?? { top: 0, bottom: innerHeight };
