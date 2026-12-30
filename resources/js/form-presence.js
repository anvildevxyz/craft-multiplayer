// Presence in the form: the focused field of each user gets an outline with a name tag. A text input
// also gets the user's caret and selection, as Yjs relative positions in the field's Y.Text. With the
// author colors on, the text of each author in a text input gets the author's color. With soft locks
// on, a focused value field is read-only for the other members (locks.js).

import * as Y from 'yjs';
import { createAuthorView, place } from './author-view.js';
import { NO_AUTHORSHIP } from './authorship.js';
import { colorOf } from './avatars.js';
import { fromBase64, toBase64 } from './bytes.js';
import { canLock, scopeLocks } from './locks.js';
import { authorsShown, onAuthorsShown } from './presence-ui.js';
import { t } from './i18n.js';
import { boxOf, inputOf, viewOf } from './renderers.js';
import { hasSelection } from './undo.js';

/** The presence of a form binding. ctx is the binding (fields.js). */
export function formPresence(ctx) {
    const { doc, awareness, texts, controls, scope } = ctx;
    // The local user's state in the awareness, or null.
    let local = null;
    let blurTimer = null;
    let renderQueued = false;

    // Soft locks: this client's lock, and the controls that other members hold.
    const locks = scopeLocks(ctx);

    function updateLocal(target) {
        const key = ctx.controlKeyOf(target);
        if (!key) return;
        const state = { p: key, sc: scope.id };
        const ytext = texts.get(key);
        // Without a selection (an email input), Yjs would make a caret at the start of the text.
        if (ytext && target.matches?.('input, textarea') && hasSelection(target) && target.value === ytext.toString()) {
            const encode = (index) => toBase64(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(ytext, index)));
            state.a = encode(target.selectionDirection === 'backward' ? target.selectionEnd : target.selectionStart);
            state.h = encode(target.selectionDirection === 'backward' ? target.selectionStart : target.selectionEnd);
        }
        local = state;
        awareness.setLocal(state);
        locks.focus(key);
    }

    const onFocusIn = (event) => {
        if (event.target.closest?.('.ck-editor')) return;
        clearTimeout(blurTimer);
        updateLocal(event.target);
    };
    const onFocusOut = () => {
        clearTimeout(blurTimer);
        // A popover or a modal of the field can take the focus for a moment.
        blurTimer = setTimeout(() => {
            const active = document.activeElement;
            // A field with a lock keeps it while the focus is in its menu, popover or modal (a date
            // picker, an element select modal): the idle time ends it there.
            if (locks.holds() && inPopup(active)) return;
            if (local && ctx.controlKeyOf(active) !== local.p) {
                locks.blur();
                local = null;
                awareness.clearLocal((state) => state && 'p' in state && (state.sc ?? 'page') === scope.id);
            }
        }, 250);
    };
    const onSelection = () => {
        const el = document.activeElement;
        if (el?.matches?.('input, textarea') && ctx.textKeyOf(el)) updateLocal(el);
    };
    // Input in the focused value field keeps its lock (locks.js). The cheap checks go first: this runs
    // for each keystroke.
    const onActivity = (event) => {
        const key = local?.p;
        if (!key || !canLock(controls.get(key)?.kind)) return;
        if (ctx.controlKeyOf(event.target) === key || (locks.holds() && inPopup(event.target))) locks.activity(key);
    };
    const ACTIVITY = ['input', 'change', 'keydown', 'pointerdown'];
    for (const name of ACTIVITY) document.addEventListener(name, onActivity, true);
    const onScroll = () => scheduleRender();
    document.addEventListener('focusin', onFocusIn, true);
    document.addEventListener('focusout', onFocusOut, true);
    document.addEventListener('selectionchange', onSelection);
    document.addEventListener('scroll', onScroll, true);

    function scheduleRender() {
        if (renderQueued || ctx.state.destroyed) return;
        renderQueued = true;
        requestAnimationFrame(() => {
            renderQueued = false;
            render(awareness.remote());
        });
    }

    function render(remote) {
        if (ctx.state.destroyed) return;
        const locked = locks.apply(remote, local);
        const layer = pageLayer(scope);
        layer.replaceChildren();
        const byKey = new Map();
        for (const [clientId, state] of remote) {
            const key = state.s?.p;
            if (!key || (state.s.sc ?? 'page') !== scope.id) continue;
            if (!byKey.has(key)) byKey.set(key, []);
            byKey.get(key).push([clientId, state]);
        }
        drawAuthors(layer);
        for (const [key, list] of byKey) {
            const control = boxOf(scope, key);
            const field = control?.closest('craft-field') ?? control;
            if (!field) continue;
            const box = visibleBox(field);
            if (!box) continue;
            const mark = document.createElement('div');
            mark.className = 'mp-field-mark';
            mark.dataset.path = key;
            const holder = locked.get(key);
            if (holder) mark.classList.add('mp-field-mark--locked');
            place(mark, box.left, box.top, box.width, box.bottom - box.top);
            mark.style.clipPath = markClip(box, box.view);
            layer.append(mark);
            const ring = document.createElement('div');
            ring.className = 'mp-field-ring';
            ring.style.borderColor = colorOf(list[0][1].user?.id);
            mark.append(ring);
            const names = document.createElement('div');
            names.className = 'mp-field-names';
            for (const [clientId, state] of list) {
                const tag = document.createElement('span');
                tag.className = 'mp-field-name';
                tag.dataset.client = String(clientId);
                tag.dataset.user = String(state.user?.id ?? '');
                const name = state.user?.name ?? t('Someone');
                tag.textContent = holder?.clientId === clientId ? t('{name} is editing', { name }) : name;
                tag.style.background = colorOf(state.user?.id);
                names.append(tag);
            }
            mark.append(names);
            const input = controls.get(key)?.kind === 'text' ? inputOf(scope, key) : null;
            const ytext = texts.get(key);
            if (!input || !ytext) continue;
            for (const [clientId, state] of list) drawTextSelection(layer, input, ytext, state, clientId);
        }
    }

    /** Draws a remote user's selection and caret in a text input, in viewport pixels. */
    function drawTextSelection(layer, input, ytext, state, clientId) {
        const decode = (text) => {
            try {
                const rel = Y.decodeRelativePosition(fromBase64(text));
                return Y.createAbsolutePositionFromRelativePosition(rel, doc)?.index ?? null;
            } catch {
                return null;
            }
        };
        if (!state.s.a || !state.s.h) return;
        const anchor = decode(state.s.a);
        const head = decode(state.s.h);
        if (anchor === null || head === null || input.value !== ytext.toString()) return;
        const color = colorOf(state.user?.id);
        const mirror = mirrorOf(input);
        const rects = mirror.rectsOf(Math.min(anchor, head), Math.max(anchor, head));
        const caret = mirror.caretAt(head);
        mirror.remove();
        const inside = input.getBoundingClientRect();
        const clip = (r) => r.right > inside.left && r.left < inside.right && r.bottom > inside.top && r.top < inside.bottom;
        for (const rect of rects) {
            if (rect.width < 1 || !clip(rect)) continue;
            const box = document.createElement('div');
            box.className = 'mp-selection';
            box.style.background = color;
            place(box, rect.left, rect.top, rect.width, rect.height);
            layer.append(box);
        }
        if (!caret || !clip({ ...caret, right: caret.left + 1, bottom: caret.top + caret.height })) return;
        const el = document.createElement('div');
        el.className = 'mp-caret mp-caret--field';
        el.dataset.client = String(clientId);
        el.style.background = color;
        Object.assign(el.style, { left: `${caret.left}px`, top: `${caret.top}px`, height: `${caret.height}px` });
        layer.append(el);
    }

    const authorship = ctx.session.authorship ?? NO_AUTHORSHIP;
    const view = createAuthorView(authorship.nameOf);
    // The author rects of each input, relative to its box, while its text, scroll and size stay.
    const measured = new WeakMap();

    function drawAuthors(layer) {
        view.begin();
        if (authorsShown()) {
            for (const [key, control] of controls) {
                if (control.kind !== 'text') continue;
                const ytext = texts.get(key);
                const ranges = ytext ? authorship.rangesOf(ytext) : [];
                const input = ranges.length ? inputOf(scope, key) : null;
                if (!input) continue;
                // Yjs is ahead of the input while a remote edit arrives: the marks wait for the input.
                if (input.value !== ytext.toString()) {
                    view.keep(key);
                    continue;
                }
                const marks = marksOf(input, ranges);
                layer.append(...marks);
                view.show(key, input, marks, ranges.map(({ from, to, userId }) => ({ text: input.value.slice(from, to), userId })));
            }
        }
        view.end();
    }

    /** The author marks of a text input, in viewport pixels (the page layer is fixed). */
    function marksOf(input, ranges) {
        const box = visibleBox(input);
        if (!box) return [];
        const sig = `${input.scrollLeft}|${input.scrollTop}|${box.width}|${box.height}|${input.value}`;
        let kept = measured.get(input);
        if (kept?.ranges !== ranges || kept.sig !== sig) {
            const mirror = mirrorOf(input);
            const rects = [];
            for (const { from, to, userId } of ranges) {
                for (const r of mirror.rectsOf(from, to)) rects.push({ left: r.left - box.x, top: r.top - box.y, width: r.width, height: r.height, userId });
            }
            mirror.remove();
            kept = { ranges, sig, rects };
            measured.set(input, kept);
        }
        const marks = [];
        for (const r of kept.rects) {
            const left = Math.max(box.x + r.left, box.left);
            const right = Math.min(box.x + r.left + r.width, box.right);
            const top = box.y + r.top;
            if (right - left < 1 || top + r.height <= box.top || top >= box.bottom) continue;
            marks.push(view.mark(left, top, right - left, r.height, r.userId));
        }
        return marks;
    }

    // The colors change with the text (local, remote, stored, undo), the authors and the user's choice.
    const onChange = () => {
        if (authorsShown()) scheduleRender();
    };
    texts.observeDeep(onChange);
    const offAuthors = authorship.observe(onChange);
    const offShown = onAuthorsShown(scheduleRender);

    awareness.addRenderer(render);

    return {
        updateLocal,
        scheduleRender,
        destroy() {
            offShown();
            offAuthors();
            texts.unobserveDeep(onChange);
            view.destroy();
            clearTimeout(blurTimer);
            locks.destroy();
            for (const name of ACTIVITY) document.removeEventListener(name, onActivity, true);
            document.removeEventListener('focusin', onFocusIn, true);
            document.removeEventListener('focusout', onFocusOut, true);
            document.removeEventListener('selectionchange', onSelection);
            document.removeEventListener('scroll', onScroll, true);
            awareness.removeRenderer(render);
            layerOf(scope)?.remove();
            if (local) awareness.clearLocal((state) => state === local);
        },
    };
}

// The menus, popovers and modals that a value field opens outside of its box.
const POPUP = '[role="listbox"], [role="menu"], [role="dialog"], [popover], .hud, .modal, .menu';
/** Is an element in a popup that is not a form's control? */
const inPopup = (el) => Boolean(el?.closest?.(POPUP)) && !el.closest('[data-ui-control-path]');

const layerOf = (scope) => document.querySelector(`.mp-page-layer[data-scope="${scope.id}"]`);

/** The stacking level of an overlay: its layer must be above it. */
function zIndexOf(el) {
    let top = 0;
    for (let node = el; node && node !== document.body; node = node.parentElement) {
        const z = Number.parseInt(getComputedStyle(node).zIndex, 10);
        if (Number.isFinite(z)) top = Math.max(top, z);
    }
    return top;
}

/**
 * One fixed overlay for the field marks of a scope, in viewport pixels. Craft's field boxes are web
 * components with a shadow root: a child element that no slot takes is not drawn, so the marks cannot
 * go there. A slideout's layer is above the slideout; the page's layer is below it.
 */
function pageLayer(scope) {
    const existing = layerOf(scope);
    if (existing) return existing;
    const layer = document.createElement('div');
    layer.className = 'mp-page-layer';
    layer.setAttribute('aria-hidden', 'true');
    document.body.append(layer);
    layer.dataset.scope = scope.id;
    if (scope.panel) layer.style.zIndex = String(zIndexOf(scope.panel) + 1);
    return layer;
}

/**
 * The part of an element that is in view: its rect, cut to the box that scrolls it (top and bottom),
 * and that box (`view`). Null when the element is hidden (in a closed tab) or scrolled out of the
 * content pane.
 */
function visibleBox(el) {
    const rect = el.getBoundingClientRect();
    const view = viewOf(el);
    const top = Math.max(rect.top, view.top);
    const bottom = Math.min(rect.bottom, view.bottom);
    if (!rect.height || bottom < top) return null;
    return { x: rect.left, y: rect.top, left: rect.left, right: rect.right, width: rect.width, height: rect.height, top, bottom, view };
}

// The name tags of a field mark are this far above its box, and the ring is this far around it (px):
// `.mp-field-names` and `.mp-field-ring` in presence-ui.js.
const TAG_ROOM = 16;
const RING_ROOM = 6;

/**
 * The clip-path of a field mark: the ring and the name tags, cut at the top and the bottom of the box
 * that scrolls the field (`view`). The page layer is above the page header and the footer, so a mark
 * that goes out of the content pane would draw over them. `box` is the field's visibleBox().
 */
export function markClip(box, view) {
    const room = (most, free) => Math.max(0, Math.min(most, free));
    return `inset(${-room(TAG_ROOM, box.top - view.top)}px ${-RING_ROOM}px ${-room(RING_ROOM, view.bottom - box.bottom)}px ${-RING_ROOM}px)`;
}

const MIRROR_STYLES = [
    'boxSizing', 'width', 'height', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
    'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'borderStyle',
    'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'fontStretch', 'fontVariant', 'letterSpacing',
    'wordSpacing', 'lineHeight', 'textTransform', 'textIndent', 'textAlign', 'tabSize', 'direction',
];

/**
 * Measures text positions in an input or a textarea: a hidden copy with the same styles, at the same
 * place, scrolled the same way. Returns rectsOf(start, end) (the rects of a text range), caretAt(index)
 * and remove(), in viewport pixels.
 */
function mirrorOf(input) {
    const style = getComputedStyle(input);
    const box = input.getBoundingClientRect();
    const mirror = document.createElement('div');
    // The class keeps this change out of the form scan (overlays.js).
    mirror.className = 'mp-mirror';
    for (const name of MIRROR_STYLES) mirror.style[name] = style[name];
    const multiline = input.tagName === 'TEXTAREA';
    Object.assign(mirror.style, {
        position: 'fixed',
        left: `${box.left}px`,
        top: `${box.top}px`,
        visibility: 'hidden',
        overflow: 'hidden',
        whiteSpace: multiline ? 'pre-wrap' : 'pre',
        overflowWrap: multiline ? 'break-word' : 'normal',
        borderColor: 'transparent',
        pointerEvents: 'none',
    });
    const text = document.createTextNode(input.value || '\u200b');
    mirror.append(text);
    document.body.append(mirror);
    // A horizontal scroll of the input moves its text; the copy scrolls the same way.
    mirror.scrollLeft = input.scrollLeft;
    mirror.scrollTop = input.scrollTop;
    const length = input.value.length;
    const range = document.createRange();
    const clamp = (i) => Math.max(0, Math.min(i, length));
    const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.3;
    return {
        rectsOf(start, end) {
            if (end <= start) return [];
            range.setStart(text, clamp(start));
            range.setEnd(text, clamp(end));
            return [...range.getClientRects()];
        },
        caretAt(index) {
            range.setStart(text, clamp(index));
            range.setEnd(text, clamp(index));
            const rect = range.getClientRects()[0] ?? range.getBoundingClientRect();
            return rect ? { left: rect.left, top: rect.top, height: rect.height || lineHeight } : null;
        },
        remove: () => mirror.remove(),
    };
}
