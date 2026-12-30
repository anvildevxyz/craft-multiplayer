// The view of author colors, for text inputs (form-presence.js) and CKEditor fields
// (editor-authors.js): the marks, the author's name on hover, and a note for screen readers.

import { colorOf } from './avatars.js';
import { clip, t } from './i18n.js';

// The most parts of text that the note of a field names: a screen reader reads the whole note.
export const NOTE_PARTS = 20;

// The notes for screen readers get page-wide unique IDs.
let noteCount = 0;

/** The IDs in an element's aria-describedby. */
const describedBy = (el) => (el.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean);

/** Places an overlay element, in pixels of its layer. */
export function place(el, left, top, width, height) {
    Object.assign(el.style, { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` });
}

/**
 * The author view of a binding. nameOf(userId) gives an author's name, or null. A render calls
 * begin(), then show() or keep() for each field with authors, then end().
 *
 *   mark(left, top, width, height, userId)   a mark in the author's color, in pixels of its layer
 *   show(key, el, marks, parts)   the marks of a field and its note: parts [{ text, userId }] (the note
 *                                 names the first NOTE_PARTS)
 *   keep(key)                     the field's marks and note stay as they are
 *   end()                         the fields that the render did not show or keep lose their note
 */
export function createAuthorView(nameOf) {
    const name = (userId) => nameOf(userId) ?? t('Someone');
    // Each field with authors: key → { el, note, text, marks }. A mark's box is in `boxes`.
    const fields = new Map();
    const boxes = new WeakMap();
    let seen = new Set();
    let tip = null;
    let hovered = null;

    function mark(left, top, width, height, userId) {
        const el = document.createElement('div');
        el.className = 'mp-author';
        el.dataset.user = userId;
        el.style.setProperty('--mp-author', colorOf(userId));
        place(el, left, top, width, height);
        boxes.set(el, { left, top, right: left + width, bottom: top + height });
        return el;
    }

    /** Tells a screen reader who wrote which text: a hidden note that describes the field. */
    function show(key, el, marks, parts) {
        seen.add(key);
        let entry = fields.get(key);
        if (entry?.el !== el) {
            if (entry) forget(key);
            const note = document.createElement('span');
            note.className = 'mp-author-note';
            note.id = `mp-authors-${++noteCount}`;
            document.body.append(note);
            entry = { el, note, text: null, marks: [] };
            fields.set(key, entry);
        }
        entry.marks = marks;
        const ids = describedBy(el);
        if (!ids.includes(entry.note.id)) el.setAttribute('aria-describedby', [...ids, entry.note.id].join(' '));
        const sentences = parts.slice(0, NOTE_PARTS).map(({ text: part, userId }) => t('{name} wrote “{text}”.', { name: name(userId), text: clip(part, 60) }));
        if (parts.length > NOTE_PARTS) sentences.push(t('And {count} more parts.', { count: parts.length - NOTE_PARTS }));
        const text = sentences.join(' ');
        if (entry.text !== text) entry.note.textContent = entry.text = text;
    }

    function forget(key) {
        const entry = fields.get(key);
        if (!entry) return;
        fields.delete(key);
        const ids = describedBy(entry.el).filter((id) => id !== entry.note.id);
        if (ids.length) entry.el.setAttribute('aria-describedby', ids.join(' '));
        else entry.el.removeAttribute('aria-describedby');
        entry.note.remove();
    }

    // The hover: the author's name above the text. The marks let the pointer through to the field. The
    // boxes are in pixels of their layer: one rect read for each layer, not one for each mark.
    const onPointerMove = ({ clientX: x, clientY: y }) => {
        const origins = new Map();
        let hit = null;
        for (const { marks } of fields.values()) {
            for (const el of marks) {
                const layer = el.parentElement;
                if (!layer) continue;
                if (!origins.has(layer)) origins.set(layer, layer.getBoundingClientRect());
                const { left, top } = origins.get(layer);
                const box = boxes.get(el);
                if (x >= left + box.left && x < left + box.right && y >= top + box.top && y < top + box.bottom) {
                    hit = { el, left: left + box.left, top: top + box.top };
                    break;
                }
            }
            if (hit) break;
        }
        if (hit?.el === hovered) return;
        if (!hit) {
            hideTip();
            return;
        }
        hovered = hit.el;
        const userId = hit.el.dataset.user;
        if (!tip) {
            tip = Object.assign(document.createElement('div'), { className: 'mp-field-name mp-author-tip' });
            // The note of the field has the name for a screen reader.
            tip.setAttribute('aria-hidden', 'true');
        }
        tip.textContent = name(userId);
        tip.style.background = colorOf(userId);
        Object.assign(tip.style, { left: `${hit.left}px`, top: `${hit.top}px` });
        if (!tip.isConnected) document.body.append(tip);
    };
    let hoverOn = false;
    function listenForHover(on) {
        if (on === hoverOn) return;
        hoverOn = on;
        if (on) document.addEventListener('pointermove', onPointerMove, { passive: true });
        else document.removeEventListener('pointermove', onPointerMove);
    }
    function hideTip() {
        hovered = null;
        tip?.remove();
    }

    return {
        mark,
        show,
        keep: (key) => seen.add(key),
        begin() {
            seen = new Set();
        },
        end() {
            for (const key of [...fields.keys()]) if (!seen.has(key)) forget(key);
            const any = [...fields.values()].some(({ marks }) => marks.length > 0);
            if (!any) hideTip();
            listenForHover(any);
        },
        destroy() {
            listenForHover(false);
            for (const key of [...fields.keys()]) forget(key);
            hideTip();
        },
    };
}
