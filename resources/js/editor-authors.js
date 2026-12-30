// Author colors in CKEditor fields: the text of each author in the author's color, as marks in
// a layer of their own in the editor's main box. They are never in the CKEditor model, so the saved
// HTML does not change. The ranges come from the Yjs text of each block (authorship.js).

import { createAuthorView } from './author-view.js';
import { layerOf, rangeRects } from './awareness.js';
import { authorsShown, onAuthorsShown } from './presence-ui.js';

const LAYER = 'mp-author-layer';
const RETRY_MS = 300;

/** The text of an inline element that is not text (an image, a nested entry): one character. */
export const EMBED = '\ufffc';

const textOf = (block) => [...block.getChildren()].map((child) => (child.is('$text') ? child.data : EMBED)).join('');

const yTextOf = (ytext) => ytext.toDelta().map(({ insert }) => (typeof insert === 'string' ? insert : EMBED)).join('');

/**
 * Draws the author colors of the session's CKEditor fields. It runs as an awareness renderer, but a
 * field is drawn again only when its editor rendered, the authors changed, or its width changed: a
 * caret move of another member does not measure the marks again. Returns { destroy }.
 */
export function editorAuthors(session) {
    const { authorship, awareness } = session;
    const view = createAuthorView(authorship.nameOf);
    // The editors that this module listens to, the editors whose view rendered since their marks were
    // drawn, and what each field was drawn for (the authors' version and the size of the editor).
    const watched = new Map();
    const rendered = new WeakSet();
    const drawn = new WeakMap();
    let retry = null;

    /**
     * The marks and the note parts of a field, in pixels of its layer. Null while the model and Yjs
     * differ in a block with authors (a remote change on its way, a held post-fix): the ranges are
     * Yjs indexes.
     */
    function measure(layer, { editor, binding }) {
        const origin = layer.parentElement.getBoundingClientRect();
        const marks = [];
        const parts = [];
        for (const { block, ytext } of binding.textBlocks()) {
            const ranges = authorship.rangesOf(ytext);
            if (!ranges.length) continue;
            const text = textOf(block);
            if (text !== yTextOf(ytext)) return null;
            for (const { from, to, userId } of ranges) {
                const start = editor.model.createPositionAt(block, Math.min(from, block.maxOffset));
                const end = editor.model.createPositionAt(block, Math.min(to, block.maxOffset));
                parts.push({ text: text.slice(from, to), userId });
                for (const rect of rangeRects(editor, start, end)) marks.push(view.mark(rect.left - origin.left, rect.top - origin.top, rect.width, rect.height, userId));
            }
        }
        return { marks, parts };
    }

    function render() {
        view.begin();
        const shown = authorsShown();
        // First all reads, then all writes: one layout for all fields.
        const writes = [];
        for (const [editable, entry] of session.bindings) {
            const { editor, field } = entry;
            if (!watched.has(editor)) {
                const onRender = () => rendered.add(editor);
                editor.editing.view.on('render', onRender);
                watched.set(editor, onRender);
            }
            const layer = layerOf(editable, shown, LAYER);
            if (!layer) continue;
            if (!shown) {
                layer.replaceChildren();
                drawn.delete(editable);
                continue;
            }
            const sig = `${authorship.version()}|${layer.parentElement.clientWidth}x${layer.parentElement.clientHeight}`;
            if (!rendered.has(editor) && drawn.get(editable)?.sig === sig) {
                if (drawn.get(editable).parts.length) view.keep(field);
                continue;
            }
            const measured = measure(layer, entry);
            if (!measured) {
                // The old marks stay; try again soon (the model can be equal to Yjs again without a render).
                if (drawn.get(editable)?.parts.length) view.keep(field);
                retry ??= setTimeout(() => {
                    retry = null;
                    awareness.scheduleRender();
                }, RETRY_MS);
                continue;
            }
            rendered.delete(editor);
            const { marks, parts } = measured;
            drawn.set(editable, { sig, parts });
            writes.push(() => {
                layer.replaceChildren(...marks);
                if (parts.length) view.show(field, editable, marks, parts);
            });
        }
        for (const write of writes) write();
        view.end();
        // The editor of a field that closed (a slideout): stop listening, so that it can go.
        if (watched.size > session.bindings.size) {
            const open = new Set([...session.bindings.values()].map(({ editor }) => editor));
            for (const [editor, onRender] of watched) {
                if (open.has(editor)) continue;
                editor.editing.view.off('render', onRender);
                watched.delete(editor);
            }
        }
    }

    const onChange = () => {
        if (authorsShown()) awareness.scheduleRender();
    };
    const offAuthors = authorship.observe(onChange);
    const offShown = onAuthorsShown(awareness.scheduleRender);
    awareness.addRenderer(render);

    return {
        destroy() {
            clearTimeout(retry);
            offShown();
            offAuthors();
            awareness.removeRenderer(render);
            view.destroy();
            for (const [editor, onRender] of watched) editor.editing.view.off('render', onRender);
            for (const editable of session.bindings.keys()) layerOf(editable, false, LAYER)?.remove();
        },
    };
}
