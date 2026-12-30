// Two-way binding between a CKEditor 5 model root and a Y.XmlFragment.
//
// Shape in Yjs: every model element is an XmlElement('b', { __name: <model name>, ...attrs }).
//   - A text container (the schema allows $text: paragraph, heading, ...) has one XmlText child.
//     Inline model elements (softBreak, inline images, ...) are embeds in that text.
//   - Any other element (blockQuote, table, tableRow, tableCell, ...) has XmlElement children,
//     to any depth.
//   fragment = [ b{paragraph}[XmlText], b{blockQuote}[ b{paragraph}[XmlText] ], b{table}[ b{tableRow}[ b{tableCell}[ ... ] ] ] ]

import * as Y from 'yjs';
import { NO_AUTHOR } from './authorship.js';

const NAME = '__name';

/**
 * Does a model batch only move content (split, merge, move), with no insert? The moved text is written
 * again in its new block, but the user did not write it: the transaction gets NO_AUTHOR (authorship.js).
 */
const onlyMoves = (batch) => {
    const types = batch.operations.filter((op) => op.isDocumentOperation).map((op) => op.type);
    return types.some((type) => type === 'split' || type === 'merge' || type === 'move') && !types.includes('insert');
};

// How long a client that is not the leader holds a post-fix before it writes its own (see bind()).
export const FIX_FALLBACK = 2000;

// The most forwards that a binding keeps (see `forwards` in bind()): the oldest goes first.
const MAX_FORWARDS = 100;
// The place of an inline element in the text of a block, as one character (Yjs counts it as one unit).
const EMBED = '\uFFFC';

// List marker formatting (listItemBold, listItemItalic, …) is derived: CKEditor's ListFormatting takes it
// from the first block of each list item and copies it to all blocks of the item. Its post-fixer does
// this only for the list items that a change touches, so a value can stay old (for example when the
// first block of an item changes through a removal next to it). Two editors that reach the same content
// by different operations then keep different old values, and their HTML differs.
// fixListFormatting applies the same rule to every list item in the document, and removes the values
// from blocks that are not in a list, so the value depends on the content only.
const LIST_TYPES = ['numbered', 'bulleted', 'customNumbered', 'customBulleted'];
const isListBlock = (n) => !!n && n.is('element') && n.hasAttribute('listItemId');

/** The blocks of the list item that `block` belongs to, in order (CKEditor's getAllListItemBlocks). */
function listItemBlocks(block) {
    const indent = block.getAttribute('listIndent');
    const id = block.getAttribute('listItemId');
    const walk = (direction) => {
        const out = [];
        for (let n = block[direction]; isListBlock(n); n = n[direction]) {
            const level = n.getAttribute('listIndent');
            if (level > indent) continue; // a nested list inside the item
            if (level < indent || n.getAttribute('listItemId') !== id) break;
            out.push(n);
        }
        return out;
    };
    return [...walk('previousSibling').reverse(), block, ...walk('nextSibling')];
}

/** The marker formatting of a list item, from its first block (CKEditor's ListFormatting rule). */
function listItemFormat(model, first, formats) {
    const schema = model.schema;
    const out = {};
    if (!LIST_TYPES.includes(first.getAttribute('listType')) || schema.isLimit(first)) return out;
    if (first.isEmpty) {
        for (const f of formats) out[f] = first.getAttribute(`selection:${f}`);
        return out;
    }
    const open = new Set(formats);
    const walker = model.createRangeIn(first).getWalker({ ignoreElementEnd: true });
    for (const { item } of walker) {
        for (const f of open) {
            if (schema.checkAttribute(item, f)) {
                const value = item.getAttribute(f);
                if (value === undefined || (out[f] !== undefined && out[f] !== value)) {
                    open.delete(f);
                    out[f] = undefined;
                } else if (out[f] === undefined) out[f] = value;
            } else if (!(f in out)) out[f] = undefined;
        }
        if (!open.size) break;
        if (schema.isLimit(item)) walker.jumpTo(model.createPositionAfter(item));
    }
    return out;
}

/**
 * Sets the derived marker formatting on the list blocks of the document. True if it changed the model.
 * paths (the binding's changedPaths()): only the containers whose children changed, and the list items
 * of the changed blocks in the other containers; null: every list block.
 */
function fixListFormatting(model, writer, root, loaded, paths = null) {
    const formats = Object.keys(loaded);
    if (!formats.length) return false;
    let changed = false;
    const put = (block, key, value) => {
        if (block.getAttribute(key) === value) return;
        if (value === undefined) writer.removeAttribute(key, block);
        else writer.setAttribute(key, value, block);
        changed = true;
    };
    const fixItem = (blocks) => {
        const format = listItemFormat(model, blocks[0], formats);
        for (const block of blocks) for (const f of formats) put(block, loaded[f], format[f]);
    };
    const visit = (parent) => {
        // No operation changed the children of this container: only the items of its changed blocks.
        if (paths && !paths.direct.has(parent)) {
            const done = new Set();
            for (const child of paths.below.get(parent) ?? []) {
                if (isListBlock(child) && !done.has(child)) {
                    const blocks = listItemBlocks(child);
                    for (const block of blocks) done.add(block);
                    fixItem(blocks);
                }
                if (!model.schema.checkChild(child, '$text')) visit(child);
            }
            return;
        }
        for (const child of parent.getChildren()) {
            if (!child.is('element')) continue;
            // A block that left a list keeps its old marker formatting: CKEditor's schema does not
            // allow it there, but its post-fixer does not look at the block again.
            if (!isListBlock(child)) {
                for (const f of formats) put(child, loaded[f], undefined);
            } else {
                const blocks = listItemBlocks(child);
                // The first block of an item: no block of the same item comes before it.
                if (blocks[0] === child) fixItem(blocks);
            }
            if (!model.schema.checkChild(child, '$text') && (!paths || paths.below.has(child))) visit(child);
        }
    };
    if (!paths || paths.below.has(root)) visit(root);
    return changed;
}

// CKEditor cannot remove a post-fixer. So the binding adds its post-fixers once for each editor, and
// they call the editor's current binding: editor → { current: { wrapText, listFormatting } | null }.
const postFixers = new WeakMap();

function postFixersOf(editor) {
    let hooks = postFixers.get(editor);
    if (!hooks) {
        hooks = { current: null };
        postFixers.set(editor, hooks);
        editor.model.document.registerPostFixer((writer) => hooks.current?.wrapText(writer) ?? false);
        editor.model.document.registerPostFixer((writer) => hooks.current?.listFormatting(writer) ?? false);
    }
    return hooks;
}

/**
 * Binds an editor to a Y.XmlFragment.
 *
 * origin: the origin of the transactions of the local user's edits. An undo manager tracks it.
 * systemOrigin: the origin of the writes that are not undo steps: post-fixes of remote changes, and
 * batches that CKEditor does not undo (setData, a change with isUndoable: false). The Yjs observer
 * ignores both origins.
 *
 * isLeader: tells if this client writes the fixes that CKEditor's post-fixers make after a remote
 * change. Post-fixers insert content (a missing table cell, an empty paragraph). If every client
 * wrote its own fix, Yjs would keep all copies, and the next post-fix would add more: a livelock.
 * The other clients keep the fix local until the leader's fix arrives (the model then equals Yjs
 * again, and the hold ends at once), or until fixWait passes (the leader left, or does not have the field).
 * fixWait: ms (default FIX_FALLBACK), or a function that returns ms or undefined. The binding calls
 * it each time a hold starts, so the wait can follow a change of the transport. A slow transport
 * needs a longer wait: a client that writes its fix before the leader's fix arrives adds the content
 * twice (a table gets a column more).
 */
export function bind(editor, yfrag, { origin = {}, systemOrigin = { system: origin }, isLeader = () => true, fixWait = FIX_FALLBACK } = {}) {
    const model = editor.model;
    const root = model.document.getRoot();
    // WeakMaps: a removed model element or a deleted Yjs type can go away with its entry.
    const m2y = new WeakMap();
    const y2m = new WeakMap();
    const doc = yfrag.doc;

    // Editor-local or derived attributes: every editor computes these itself, so they are never synced.
    const local = (k) => k.startsWith('listItem') && k !== 'listItemId';
    const attrsOf = (node) => Object.fromEntries([...node.getAttributes()].filter(([k]) => !local(k)));
    const key = (a) => JSON.stringify(Object.keys(a).sort().map((k) => [k, a[k]]));
    // A text container holds text and inline elements. Other elements hold elements.
    const isText = (el) => model.schema.checkChild(el, '$text');
    const attached = (m) => m && m.root === root;
    const live = (y) => y && !y._item?.deleted;

    function modelUnits(el) {
        const units = [];
        for (const child of el.getChildren()) {
            if (child.is('$text')) {
                const a = attrsOf(child);
                for (const ch of child.data) units.push({ t: ch, a });
            } else {
                units.push({ e: { name: child.name, attrs: attrsOf(child) }, a: {} });
            }
        }
        return units;
    }

    function yUnits(ytext) {
        const units = [];
        for (const op of ytext.toDelta()) {
            const a = op.attributes || {};
            if (typeof op.insert === 'string') {
                for (const ch of op.insert) units.push({ t: ch, a });
            } else {
                units.push({ e: op.insert, a });
            }
        }
        return units;
    }

    // Yjs counts UTF-16 code units: a text unit above has 1 or 2 of them (a character above U+FFFF has
    // 2), an embed has 1.
    const unitSize = (u) => u.t?.length ?? 1;
    const sizeOf = (units) => units.reduce((n, u) => n + unitSize(u), 0);
    const sameContent = (u, v) => (u.t !== undefined ? u.t === v.t : v.e !== undefined && JSON.stringify(u.e) === JSON.stringify(v.e));
    const sameUnit = (u, v) => sameContent(u, v) && key(u.a) === key(v.a);

    function withNulls(next, prev) {
        const out = { ...next };
        for (const k of Object.keys(prev)) if (!(k in next)) out[k] = null;
        return out;
    }

    function syncTextToY(el, ytext) {
        const next = modelUnits(el);
        const prev = yUnits(ytext);
        // p: the length of the common start in units, start: in UTF-16 code units (the Yjs index).
        let p = 0;
        let start = 0;
        while (p < next.length && p < prev.length && sameUnit(next[p], prev[p])) start += unitSize(prev[p++]);
        let s = 0;
        while (s < next.length - p && s < prev.length - p && sameUnit(next[next.length - 1 - s], prev[prev.length - 1 - s])) s++;
        const nMid = next.slice(p, next.length - s);
        const pMid = prev.slice(p, prev.length - s);
        if (!nMid.length && !pMid.length) return;

        if (nMid.length === pMid.length && nMid.every((u, i) => sameContent(u, pMid[i]))) {
            // Attribute-only change: format in place so concurrent inserts survive.
            let at = start;
            nMid.forEach((u, i) => {
                const size = unitSize(u);
                if (key(u.a) !== key(pMid[i].a)) ytext.format(at, size, withNulls(u.a, pMid[i].a));
                at += size;
            });
            return;
        }

        ytext.delete(start, sizeOf(pMid));
        let pos = start;
        let i = 0;
        while (i < nMid.length) {
            const u = nMid[i];
            if (u.e !== undefined) {
                ytext.insertEmbed(pos, u.e, {});
                pos++;
                i++;
                continue;
            }
            let str = '';
            const k = key(u.a);
            while (i < nMid.length && nMid[i].t !== undefined && key(nMid[i].a) === k) str += nMid[i++].t;
            // Nothing is inherited from the left neighbour: Yjs sets each of its formats that the
            // attributes do not name to null. Pass a copy, because Yjs changes the object.
            ytext.insert(pos, str, { ...u.a });
            pos += str.length;
        }
    }

    // The model elements that an operation changed since the last write to Yjs: the parents of changed
    // text and children, and elements with changed attributes or names. modelToY diffs only these and the
    // elements on their path to the root, so a keystroke costs the same in a short and in a long field.
    // `full`: diff every element (the initial state, after rebuild(), and for an operation of a type that
    // this list does not know).
    const dirty = new Set();
    let full = true;
    // While a post-fix is held (pendingFix): the elements that the held remote batches changed, apart
    // from `dirty`. A local change then writes only its own elements (writeLocal), so that the held
    // post-fix still waits for the leader's version. The held flush writes these too.
    const held = new Set();
    let heldFull = false;
    let pendingFix = false;
    const touch = (node) => {
        if (node?.is?.('element')) dirty.add(node);
    };
    // New content counts as changed in full: the list post-fixer and the post-fix check look into it.
    const touchAll = (node) => {
        if (!node?.is?.('element')) return;
        dirty.add(node);
        for (const child of node.getChildren()) touchAll(child);
    };
    /** `size` units come into `block` at `offset` (size < 0: they go): moves the merged content in it. */
    const shiftMerged = (block, offset, size) => {
        for (const hop of merged.values()) {
            if (hop.into !== block) continue;
            if (size > 0) {
                if (offset <= hop.at) hop.at += size;
                else if (offset < hop.at + hop.n) hop.n += size;
                continue;
            }
            const end = offset - size;
            const inside = Math.max(0, Math.min(end, hop.at + hop.n) - Math.max(offset, hop.at));
            hop.at -= Math.max(0, Math.min(end, hop.at) - offset);
            hop.n -= inside;
        }
    };
    // Runs before CKEditor applies the operation: its positions are valid then.
    const onOperation = (evt, [op]) => {
        if (!active || !op.isDocumentOperation || op.type === 'marker' || op.type === 'noop') return;
        if (op.type === 'merge') {
            const from = op.sourcePosition.parent;
            const into = op.targetPosition.parent;
            if (isText(from) && isText(into)) merged.set(from, { into, at: op.targetPosition.offset, n: op.howMany });
        } else if (merged.size) {
            // A later operation of the same batch (text typed over a selection across two blocks) moves
            // the merged content in its block: the place of the copy must follow.
            if (op.type === 'insert') shiftMerged(op.position.parent, op.position.offset, op.nodes.maxOffset);
            else if (op.sourcePosition && op.targetPosition && Number.isInteger(op.howMany)) {
                const to = op.getMovedRangeStart?.() ?? op.targetPosition;
                shiftMerged(op.sourcePosition.parent, op.sourcePosition.offset, -op.howMany);
                shiftMerged(to.parent, to.offset, op.howMany);
            }
        }
        if (op.type === 'insert') for (const node of op.nodes) touchAll(node);
        const affected = op.affectedSelectable;
        if (affected === undefined) {
            full = true;
            return;
        }
        for (const item of [affected].flat()) {
            if (!item) continue;
            if (item.is('element')) {
                touch(item);
                touch(item.parent);
            } else if (item.is('position')) {
                touch(item.parent);
            } else if (item.is('range')) {
                // An attribute change changes no child list. Its parent counts only where the list
                // post-fixer reads the siblings (a parent of blocks) or for text: an attribute of a table
                // cell does not write the list of its row.
                const attribute = op.type.endsWith('Attribute');
                for (const { parent } of [item.start, item.end]) {
                    if (!attribute || isText(parent) || model.schema.checkChild(parent, 'paragraph')) touch(parent);
                }
                for (const node of item.getItems({ shallow: true })) touch(node);
            } else {
                full = true;
            }
        }
    };
    /** The paths of the changed elements (pathsOf), or null: diff all elements. */
    const changedPaths = () => (full ? null : pathsOf(dirty));
    /**
     * The elements of a list that are still in the root, and their paths:
     *   direct: the elements
     *   below:  each element and each ancestor → its children on a path to an element of the list
     */
    function pathsOf(elements) {
        const direct = new Set();
        const below = new Map();
        for (const el of elements) {
            if (!attached(el)) continue;
            direct.add(el);
            for (let p = el, child = null; p; child = p, p = p.parent) {
                const known = below.get(p);
                if (known) {
                    if (child) known.add(child);
                    break;
                }
                below.set(p, new Set(child ? [child] : []));
            }
        }
        return { direct, below };
    }
    /** True if `el` must be diffed: `changed` is null (all), or `el` is changed or on a path. */
    const onPath = (changed, el) => !changed || changed.below.has(el);
    function clearChanged() {
        dirty.clear();
        merged.clear();
        full = false;
    }

    // Yjs cannot move text. A write that moves a text block (a join of two paragraphs, a block quote
    // around a block, a block in a new place) deletes the block's Yjs text and writes the text again in
    // another Yjs text. A member who types in the block at the same time writes into the deleted text:
    // Yjs drops that. So the member that moves a block keeps a forward: deleted Yjs text → the place of
    // its copy. When text arrives in the deleted text, this member writes it into the copy (rescue()).
    // Only this member does: no other member knows which text the write did not see.
    //
    // A forward: { target, start, end, head, tail, len, known }
    //   target:      the Yjs text with the copy
    //   start, end:  relative positions around the copy in `target`
    //   len:         the length of the deleted text; its first `head` and last `tail` units are in the
    //                copy as they were (the middle is not: the same batch changed it)
    //   known:       the items that the write saw in the deleted text: client → [[clock, length]]
    const forwards = new Map();
    // model block → { into, at, n }: a merge operation moved its content into `into`, at offset `at`.
    const merged = new Map();
    // During a write: model block → the state of its Yjs text before the write deleted it.
    const leaving = new Map();
    const absolute = (relative) => Y.createAbsolutePositionFromRelativePosition(relative, doc)?.index ?? 0;
    // The start stays with the first unit of the copy, the end with the last one.
    const around = (ytext, s, e) => [Y.createRelativePositionFromTypeIndex(ytext, s, e > s ? 0 : -1), Y.createRelativePositionFromTypeIndex(ytext, e, -1)];
    /** The index in the copy (between s and e) for index i of the deleted text. */
    const forwarded = ({ head, tail, len }, i, s, e) => (i <= head ? Math.min(s + i, e) : len - i <= tail ? Math.max(e - (len - i), s) : Math.min(s + head, e));
    /** How many units of an item the write saw (`known` of a forward). Yjs can merge deleted items. */
    const knownUnits = (known, item) => {
        const to = item.id.clock + item.length;
        let n = 0;
        for (const [clock, length] of known.get(item.id.client) ?? []) n += Math.max(0, Math.min(to, clock + length) - Math.max(item.id.clock, clock));
        return n;
    };
    const know = (known, item) => {
        if (!known.has(item.id.client)) known.set(item.id.client, []);
        known.get(item.id.client).push([item.id.clock, item.length]);
    };

    /** The state of a Yjs text that a write is about to delete, and the forwards that point into it. */
    function capture(ytext) {
        const known = new Map();
        let text = '';
        for (let item = ytext._start; item; item = item.right) {
            if (item.deleted || !item.countable) continue;
            text += item.content instanceof Y.ContentString ? item.content.str : EMBED.repeat(item.length);
            know(known, item);
        }
        const older = [...forwards.values()].filter((f) => f.target === ytext).map((f) => ({ forward: f, s: absolute(f.start), e: absolute(f.end) }));
        return { ytext, text, known, older };
    }

    /** Before a write deletes a Yjs element: captures its text blocks that go to another place. */
    function leave(y) {
        if (!(y instanceof Y.XmlElement)) return;
        const first = y.get(0);
        if (!(first instanceof Y.XmlText)) return y.toArray().forEach(leave);
        const m = y2m.get(y);
        if (m && !leaving.has(m) && (attached(m) || merged.has(m))) leaving.set(m, capture(first));
    }

    /** At the end of a write: a forward for each deleted Yjs text whose text is in another Yjs text now. */
    function forwardMoved() {
        for (const [m, was] of leaving) {
            if (!was.ytext._item?.deleted) continue;
            let block = m;
            let base = 0;
            let n = null;
            for (let hop = merged.get(block), hops = 0; hop && hops < 10; hop = merged.get(block), hops++) {
                base += hop.at;
                n ??= hop.n;
                block = hop.into;
            }
            const yel = attached(block) ? m2y.get(block) : null;
            const ytext = live(yel) ? yel.get(0) : null;
            if (!(ytext instanceof Y.XmlText)) continue;
            let copy = modelUnits(block).map((u) => u.t ?? EMBED).join('');
            if (n !== null) copy = copy.substr(base, n);
            const a = was.text;
            let head = 0;
            while (head < a.length && head < copy.length && a[head] === copy[head]) head++;
            let tail = 0;
            while (tail < a.length - head && tail < copy.length - head && a[a.length - 1 - tail] === copy[copy.length - 1 - tail]) tail++;
            const [start, end] = around(ytext, base, base + copy.length);
            const forward = { target: ytext, start, end, head, tail, len: a.length, known: was.known };
            // Forwards into the deleted text go on to the copy.
            for (const { forward: f, s, e } of was.older) {
                f.target = ytext;
                [f.start, f.end] = around(ytext, forwarded(forward, s, base, base + copy.length), forwarded(forward, e, base, base + copy.length));
            }
            forwards.set(was.ytext, forward);
            if (forwards.size > MAX_FORWARDS) forwards.delete(forwards.keys().next().value);
            // Yjs must not collect the deleted text and its deleted parents: an item that arrives for a
            // collected parent has no content. (Yjs's UndoManager keeps deleted items in the same way.)
            for (let item = was.ytext._item; item?.deleted; item = item.parent._item) item.keep = true;
        }
        leaving.clear();
    }

    /** changed: the elements to diff in `el` (changedPaths()); null: all of them. */
    function syncElementToY(el, yel, changed = null) {
        // A missing name is a transient state while out-of-order updates are pending: do not overwrite it.
        const yName = yel.getAttribute(NAME);
        if (yName !== undefined && yName !== el.name) yel.setAttribute(NAME, el.name);
        if (yName === undefined && yel._item?.id.client === doc.clientID) yel.setAttribute(NAME, el.name);
        const a = attrsOf(el);
        const ya = yel.getAttributes();
        for (const [k, v] of Object.entries(a)) if (ya[k] !== v) yel.setAttribute(k, v);
        for (const k of Object.keys(ya)) if (k !== NAME && !(k in a)) yel.removeAttribute(k);

        if (isText(el)) {
            let ytext = yel.get(0);
            if (!(ytext instanceof Y.XmlText) || yel.length !== 1) {
                // The element changed kind, for example a pending update left it without its text.
                if (yel.length) yel.delete(0, yel.length);
                yel.insert(0, [new Y.XmlText()]);
                ytext = yel.get(0);
            }
            syncTextToY(el, ytext);
        } else {
            syncChildrenToY(el, yel, changed);
        }
    }

    /** Makes the XmlElement children of yParent match the element children of a model container. */
    function syncChildrenToY(parent, yParent, changed = null) {
        // No operation changed the children of this container, only elements in them: diff only those.
        // Their Yjs elements must be in place; else the full list diff below finds out why.
        if (changed && !changed.direct.has(parent)) {
            const inPlace = [...changed.below.get(parent)].map((m) => [m, m2y.get(m)]);
            if (inPlace.every(([, y]) => y && y.parent === yParent && live(y))) {
                for (const [m, y] of inPlace) syncElementToY(m, y, changed);
                return;
            }
        }
        const models = [...parent.getChildren()].filter((m) => m.is('element'));
        const desired = models.map((m) => {
            const y = m2y.get(m);
            return y && y.parent === yParent && live(y) ? y : null;
        });
        const keep = new Set(desired.filter(Boolean));
        const ys = yParent.toArray();
        for (let i = ys.length - 1; i >= 0; i--) {
            if (!keep.has(ys[i])) {
                leave(ys[i]);
                y2m.delete(ys[i]);
                yParent.delete(i, 1);
            }
        }

        let j = 0;
        for (let k = 0; k < models.length; k++) {
            const m = models[k];
            const y = desired[k];
            if (y && yParent.get(j) === y) {
                // An element that no operation changed, with no changed element in it, equals Yjs.
                if (onPath(changed, m)) syncElementToY(m, y, changed);
                j++;
                continue;
            }
            if (y) {
                const idx = yParent.toArray().indexOf(y);
                leave(y);
                y2m.delete(y);
                yParent.delete(idx, 1);
                if (idx < j) j--;
            }
            // The block is in another container now, and its old Yjs element goes with the old container.
            const old = m2y.get(m);
            if (live(old)) leave(old);
            const ny = new Y.XmlElement('b');
            yParent.insert(j, [ny]);
            m2y.set(m, ny);
            y2m.set(ny, m);
            syncElementToY(m, ny);
            j++;
        }
        if (yParent.length > j) {
            yParent.toArray().slice(j).forEach(leave);
            yParent.delete(j, yParent.length - j);
        }
    }

    function modelToY(by = origin, moved = false) {
        const changed = changedPaths();
        // clearChanged() empties `merged`, but this write needs it.
        const merges = [...merged];
        clearChanged();
        if (!onPath(changed, root)) return;
        doc.transact((transaction) => {
            if (moved) transaction.meta.set(NO_AUTHOR, true);
            for (const [from, to] of merges) merged.set(from, to);
            try {
                syncChildrenToY(root, yfrag, changed);
                forwardMoved();
            } finally {
                merged.clear();
                leaving.clear();
            }
        }, by);
    }

    /** True if an item is new in a transaction. */
    const isNew = (transaction, item) => item.id.clock >= (transaction.beforeState.get(item.id.client) ?? 0);
    let rescuing = false;
    /** Writes the text that a transaction put into a deleted Yjs text into the copy of that text. */
    function rescue(deleted, transaction) {
        const forward = forwards.get(deleted);
        const block = y2m.get(forward.target.parent);
        if (!live(forward.target.parent) || !attached(block)) {
            forwards.delete(deleted);
            return;
        }
        // The new items in the order of the text, each with its index in the deleted text and its format.
        const found = [];
        const format = {};
        let index = 0;
        for (let item = deleted._start; item; item = item.right) {
            if (!isNew(transaction, item)) {
                index += knownUnits(forward.known, item);
                continue;
            }
            const content = item.content;
            if (content instanceof Y.ContentFormat) format[content.key] = content.value;
            if (!(content instanceof Y.ContentString || content instanceof Y.ContentEmbed)) continue;
            found.push({ index, size: item.length, text: content.str, embed: content.embed, format: { ...format } });
            know(forward.known, item);
            index += item.length;
        }
        if (!found.length) return;
        const s = absolute(forward.start);
        let e = Math.max(s, absolute(forward.end));
        const before = forward.target.length;
        rescuing = true;
        try {
            model.enqueueChange({ isUndoable: false }, (writer) => {
                for (const f of found) {
                    const position = writer.createPositionAt(block, Math.min(forwarded(forward, f.index, s, e), block.maxOffset));
                    if (f.index <= forward.head) forward.head += f.size;
                    else if (forward.len - f.index <= forward.tail) forward.tail += f.size;
                    forward.len += f.size;
                    e += f.size;
                    if (f.embed) {
                        writer.insert(writer.createElement(f.embed.name, f.embed.attrs), position);
                        continue;
                    }
                    // The format of the text before it, and what the sender set for the new text.
                    const left = position.textNode ?? position.nodeBefore;
                    writer.insertText(f.text, clean({ ...(left?.is('$text') || left?.is('$textProxy') ? attrsOf(left) : {}), ...f.format }), position);
                }
            });
        } finally {
            rescuing = false;
        }
        // The new text is a part of the copy now. Without the write (a change block was open), the
        // positions are not known.
        if (forward.target.length === before + found.reduce((n, f) => n + f.size, 0)) [forward.start, forward.end] = around(forward.target, s, e);
        else forwards.delete(deleted);
    }
    const onAfterTransaction = (transaction) => {
        if (!active || !forwards.size || transaction.origin === origin || transaction.origin === systemOrigin) return;
        const hit = new Set();
        Y.iterateDeletedStructs(transaction, transaction.deleteSet, (item) => {
            if (forwards.has(item.parent) && isNew(transaction, item)) hit.add(item.parent);
        });
        for (const deleted of hit) {
            // An error here would go up into the caller of Y.applyUpdate (the transport). The room goes
            // on without this text and without its forward.
            try {
                rescue(deleted, transaction);
            } catch (error) {
                forwards.delete(deleted);
                console.warn('[multiplayer] Cannot keep text that came for a moved block', error);
            }
        }
    };
    doc.on('afterTransaction', onAfterTransaction);

    const pos = (writer, el, off) => writer.createPositionAt(el, off);
    const clean = (a) => Object.fromEntries(Object.entries(a || {}).filter(([, v]) => v !== null && v !== undefined));

    function blockAttrsFromY(yel) {
        const a = { ...yel.getAttributes() };
        delete a[NAME];
        return a;
    }

    function applyDelta(writer, el, delta) {
        let off = 0;
        for (const op of delta) {
            if (op.retain !== undefined) {
                if (op.attributes) {
                    const range = writer.createRange(pos(writer, el, off), pos(writer, el, off + op.retain));
                    for (const [k, v] of Object.entries(op.attributes)) {
                        if (v === null) writer.removeAttribute(k, range);
                        else writer.setAttribute(k, v, range);
                    }
                }
                off += op.retain;
            } else if (op.delete !== undefined) {
                writer.remove(writer.createRange(pos(writer, el, off), pos(writer, el, off + op.delete)));
            } else if (typeof op.insert === 'string') {
                writer.insertText(op.insert, clean(op.attributes), pos(writer, el, off));
                off += op.insert.length;
            } else {
                writer.insert(writer.createElement(op.insert.name, op.insert.attrs), pos(writer, el, off));
                off++;
            }
        }
    }

    /** Creates the model element of yel (with all its content) at a position. */
    function createFromY(writer, yel, parent, index, created) {
        const first = yel.get(0);
        const m = writer.createElement(yel.getAttribute(NAME) || 'paragraph', blockAttrsFromY(yel));
        writer.insert(m, writer.createPositionAt(parent, index));
        y2m.set(yel, m);
        m2y.set(m, yel);
        created.add(m);
        if (first instanceof Y.XmlText) {
            applyDelta(writer, m, first.toDelta());
        } else {
            let k = 0;
            for (const child of yel.toArray()) {
                if (child instanceof Y.XmlElement) createFromY(writer, child, m, k++, created);
            }
        }
        return m;
    }

    /** Makes the element children of a model container match the XmlElement children of yParent. */
    function structureToModel(writer, yParent, parent, created) {
        const ys = yParent.toArray().filter((y) => y instanceof Y.XmlElement);
        const keep = new Set(ys.map((y) => y2m.get(y)).filter((m) => m && m.parent === parent));
        for (const m of [...parent.getChildren()]) if (!keep.has(m)) writer.remove(m);
        for (let k = 0; k < ys.length; k++) {
            const y = ys[k];
            const m = y2m.get(y);
            if (m && keep.has(m)) {
                if (parent.getChild(k) === m) continue;
                // Out of order. Remove and create it again instead of writer.move(): a move confuses
                // the change list that CKEditor's table post-fixer reads.
                writer.remove(m);
            }
            createFromY(writer, y, parent, k, created);
        }
        removeIfEmpty(writer, parent);
    }

    // Merged changes can leave a table row without cells (one user removes a column while another adds
    // rows). CKEditor never makes such a row, and its table post-fixer fails on it. So remove an empty
    // row here, and a table without rows. The leader writes the removal to Yjs (see isLeader).
    const MUST_HAVE_CHILDREN = new Set(['tableRow', 'table']);
    function removeIfEmpty(writer, element) {
        for (let el = element; el && el !== root && MUST_HAVE_CHILDREN.has(el.name) && el.childCount === 0; ) {
            const parent = el.parent;
            writer.remove(el);
            el = parent;
        }
    }

    let rebuilds = 0;
    /** Builds the whole model again from Yjs. The last resort when a remote change fails. */
    function rebuild() {
        rebuilds++;
        full = true;
        remoteChange((writer) => {
            for (const child of [...root.getChildren()]) writer.remove(child);
            const created = new Set();
            let k = 0;
            for (const y of yfrag.toArray()) if (y instanceof Y.XmlElement) createFromY(writer, y, root, k++, created);
        });
    }

    /** Depth of a Yjs type below the fragment, so that parents are handled before children. */
    const depth = (y) => {
        let d = 0;
        for (let t = y; t && t !== yfrag; t = t.parent) d++;
        return d;
    };

    const onY = (events, tr) => {
        if (tr.origin === origin || tr.origin === systemOrigin) return;
        // Read deltas now: they are only valid inside the observer call.
        const items = events.map((e) => ({
            target: e.target,
            delta: e.target instanceof Y.XmlText ? e.delta : null,
            childList: e.target !== yfrag && e.target instanceof Y.XmlElement && e.childListChanged,
            keys: e.target instanceof Y.XmlElement ? [...(e.attributesChanged || [])] : [],
        }));
        // The next write diffs these elements too. During a hold, the held write does: a remote change is
        // never part of a local write.
        // A batch that changes a held element can be the leader's version of the held post-fix.
        let recheck = pendingFix && heldFull;
        for (const { target } of items) {
            const m = target === yfrag ? root : y2m.get(target instanceof Y.XmlText ? target.parent : target);
            if (!m?.is?.('element')) continue;
            if (pendingFix && held.has(m)) recheck = true;
            (pendingFix ? held : dirty).add(m);
        }
        try { remoteChange((writer) => {
            const created = new Set();
            const inCreated = (m) => {
                for (let p = m; p && p !== root; p = p.parent) if (created.has(p)) return true;
                return false;
            };

            // 1. Structure, parents first.
            const containers = items
                .filter((i) => i.target === yfrag || i.childList)
                .map((i) => i.target)
                .sort((a, b) => depth(a) - depth(b));
            for (const yParent of containers) {
                if (yParent === yfrag) {
                    structureToModel(writer, yfrag, root, created);
                    continue;
                }
                const m = y2m.get(yParent);
                if (!attached(m) || !live(yParent) || inCreated(m)) continue;
                const first = yParent.get(0);
                if (first instanceof Y.XmlText) {
                    // A text container got its text later (pending update): fill it now.
                    for (const child of [...m.getChildren()]) writer.remove(child);
                    applyDelta(writer, m, first.toDelta());
                    created.add(m);
                } else {
                    structureToModel(writer, yParent, m, created);
                }
            }

            // 2. Text and attributes of elements that were there before.
            for (const { target, delta, keys } of items) {
                if (target === yfrag) continue;
                const yel = target instanceof Y.XmlText ? target.parent : target;
                const m = y2m.get(yel);
                if (!attached(m) || !live(yel) || inCreated(m)) continue;
                if (delta) applyDelta(writer, m, delta);
                for (const k of keys) {
                    if (k === NAME) {
                        if (yel.getAttribute(NAME)) writer.rename(m, yel.getAttribute(NAME));
                    }
                    else if (local(k)) continue;
                    else if (yel.getAttribute(k) === undefined) writer.removeAttribute(k, m);
                    else writer.setAttribute(k, yel.getAttribute(k), m);
                }
            }
        }); } catch (error) {
            // A CKEditor post-fixer can fail on a merged state that no single editor makes.
            // Build the model again from Yjs: a fresh insert, which the post-fixers handle.
            console.warn('[multiplayer] A remote change failed. The field is built again from the shared state.', error);
            // This observer runs inside Y.applyUpdate of the transport: a second error must not go up
            // into it, or the transport would lose the message.
            try {
                rebuild();
            } catch (again) {
                console.error('[multiplayer] The field cannot be built again from the shared state.', again);
            }
        }
        if (recheck) endHoldIfSame();
    };
    yfrag.observeDeep(onY);

    // CKEditor can leave text directly in a container (for example Backspace after a block quote that
    // ends with a horizontal line). Yjs has no place for it, so the editors would differ. Wrap such text
    // in a paragraph, or remove it where a paragraph is not allowed.
    let active = true;
    const wrapText = (writer) => {
        if (!active) return false;
        const parents = new Set();
        for (const change of model.document.differ.getChanges()) {
            const position = change.position ?? change.range?.start;
            if (position?.parent) parents.add(position.parent);
        }
        let changed = false;
        for (const parent of parents) {
            if (!attached(parent) || isText(parent)) continue;
            const runs = [];
            let run = null;
            for (const child of parent.getChildren()) {
                const inline = child.is('$text') || model.schema.isInline(child);
                if (inline) (run ??= []).push(child);
                else if (run) runs.push(run), (run = null);
            }
            if (run) runs.push(run);
            for (const nodes of runs.reverse()) {
                const range = writer.createRange(writer.createPositionBefore(nodes[0]), writer.createPositionAfter(nodes[nodes.length - 1]));
                if (model.schema.checkChild(parent, 'paragraph')) writer.wrap(range, 'paragraph');
                else writer.remove(range);
                changed = true;
            }
        }
        return changed;
    };

    // The format attributes that CKEditor's ListFormatting derives: { bold: 'listItemBold', … }. Empty when
    // the plugin is missing or list marker formatting is off. `_loadedFormatting` is not public API: if a
    // CKEditor update removes it, this fix does nothing and the nested fuzz test shows the difference again.
    const listFormats = editor.plugins.has('ListFormatting') ? { ...(editor.plugins.get('ListFormatting')._loadedFormatting ?? {}) } : {};
    // CKEditor also runs post-fixers when only the selection moved. The model did not change then, and the
    // last run left every list item fixed: skip the walk of the whole document.
    const listFormatting = (writer) => active && !model.document.differ.isEmpty && fixListFormatting(model, writer, root, listFormats, changedPaths());
    const hooks = postFixersOf(editor);
    const fixers = { wrapText, listFormatting };
    hooks.current = fixers;

    const remoteBatches = new WeakSet();
    /** Changes the model with the content of the room: only the leader writes the post-fixes of it. */
    const remoteChange = (fn) => {
        const batch = model.createBatch({ isUndoable: false });
        remoteBatches.add(batch);
        model.enqueueChange(batch, fn);
    };

    // A local split (Enter) keeps the model element for the head and makes a new one for the tail, and
    // m2y keeps the Yjs element with the head. Give the Yjs element to the tail, unless the tail is empty:
    // the next modelToY then makes a new element for the head and deletes the head's characters from the
    // old one. Runs after CKEditor applied the operation ('low').
    //
    // Why the tail: Yjs cannot move text. Text that others type into the block at the same time, and
    // their carets, stay with the half that keeps the element. People mostly type at the end of a
    // paragraph, so a concurrent insert at the end stays at the end. The cost: a concurrent insert in the
    // head (before the split point) moves to the start of the second block.
    const onSplit = (evt, [op]) => {
        if (!active || op.type !== 'split' || !op.isDocumentOperation) return;
        const tail = op.insertionPosition.nodeAfter;
        touch(tail);
        if (remoteBatches.has(op.batch)) return;
        const head = op.splitPosition.parent;
        if (!attached(head) || !tail?.is('element') || !isText(head) || !isText(tail) || m2y.has(tail)) return;
        const y = m2y.get(head);
        if (!live(y) || tail.maxOffset === 0) return;
        m2y.delete(head);
        m2y.set(tail, y);
        y2m.set(y, tail);
    };
    model.on('applyOperation', onSplit, { priority: 'low' });
    model.on('applyOperation', onOperation, { priority: 'high' });
    let fixTimer = null;
    const waitForFix = () => (typeof fixWait === 'function' ? fixWait() : fixWait) ?? FIX_FALLBACK;
    /** Writes the model to Yjs. A held post-fix is not the user's edit: by default, the system origin. */
    const flush = (by = systemOrigin, moved = false) => {
        clearTimeout(fixTimer);
        fixTimer = null;
        pendingFix = false;
        if (heldFull) full = true;
        else for (const el of held) dirty.add(el);
        held.clear();
        heldFull = false;
        modelToY(by, moved);
    };
    /**
     * Ends a hold when the model equals Yjs again in the held elements: the leader's post-fix is here (or
     * another change removed the difference), and this client has nothing to write. flush() then
     * writes nothing and stops the timer. While a part still differs, the hold and its timer stay.
     */
    const endHoldIfSame = () => {
        if (!active || !pendingFix) return;
        const paths = full || heldFull ? null : pathsOf([...held, ...dirty]);
        const out = [];
        if (onPath(paths, root)) compare(root, yfrag, '', out, paths);
        if (!out.length) flush();
    };
    /**
     * Writes a local change. During a hold, only the elements that the change touched (`dirty` has no held
     * element): a container that differs from Yjs only by the held post-fix is not written. A
     * changed element that the held post-fix added has no Yjs element: the diff then writes the list of
     * its container, with that part of the post-fix, so that the user's text stays (the table can get a
     * column too many, see docs/limitations.md). A client that became the leader writes the held post-fix
     * with its next write.
     */
    const writeLocal = (by, moved = false) => (pendingFix && !full && !isLeader() ? modelToY(by, moved) : flush(by, moved));
    // Every data change is diffed into Yjs: local edits, and on the leader the post-fixes of remote changes.
    const onModel = (evt, batch) => {
        // 'change', not 'change:data': CKEditor does not count stored selection attributes
        // (selection:bold on an empty block) as data, but other editors need them for list markers.
        // A change without operations (selection only) has nothing to write. Do not use the differ:
        // it leaves out changes to stored selection attributes.
        if (!batch?.operations.some((op) => op.isDocumentOperation)) return;
        // Only the user's own edits are undo steps: not the post-fixes of a remote change (on the leader),
        // and not a batch that CKEditor does not undo (setData, new entry IDs after a save).
        const by = remoteBatches.has(batch) || batch.isUndoable === false ? systemOrigin : origin;
        if (remoteBatches.has(batch) && !isLeader()) {
            // The model can now differ from Yjs by a post-fix. Wait for the leader's version of it.
            // Check again in a microtask: CKEditor's selection refresh can still change the model.
            const hold = () => {
                if (!active) return;
                if (!pendingFix) {
                    const changed = changedPaths();
                    const out = [];
                    if (onPath(changed, root)) compare(root, yfrag, '', out, changed);
                    pendingFix = out.length > 0;
                    // The model equals Yjs in the changed elements: nothing to write later.
                    if (!pendingFix) clearChanged();
                }
                // The remote batch's elements wait with the post-fix; `dirty` keeps only local changes.
                if (pendingFix) {
                    if (full) heldFull = true;
                    else for (const el of dirty) held.add(el);
                    dirty.clear();
                    full = false;
                }
                if (pendingFix && !fixTimer) fixTimer = setTimeout(flush, waitForFix());
            };
            hold();
            queueMicrotask(hold);
            return;
        }
        writeLocal(by, rescuing || (by === origin && onlyMoves(batch)));
        // CKEditor refreshes the selection after it fires 'change', in the same change block. Changes
        // made there (stored selection attributes) get no event. Write them in a microtask: it runs
        // before the next network message, and writes nothing when the model already equals Yjs.
        // They belong to the batch: a user's edit when one of the batches before it was.
        followUpBy = followUp && followUpBy === origin ? origin : by;
        if (!followUp) {
            followUp = true;
            queueMicrotask(() => {
                followUp = false;
                if (active) writeLocal(followUpBy);
            });
        }
    };
    let followUp = false;
    let followUpBy = origin;
    model.document.on('change', onModel);

    if (yfrag.length === 0) {
        // The editor's content fills the room: stored content, not the user's edit.
        modelToY(systemOrigin);
    } else {
        // The room's content, as a remote change: only the leader writes its post-fixes.
        remoteChange((writer) => structureToModel(writer, yfrag, root, new Set()));
    }

    function compareAll() {
        const out = [];
        compare(root, yfrag, '', out);
        return out;
    }

    /** Lists the differences between a model container and its Yjs element (empty = consistent). */
    function compare(parent, yParent, path, out, changed = null) {
        // As in syncChildrenToY: when the children of this container did not change, compare only the
        // changed ones, each with its own Yjs element.
        if (changed && !changed.direct.has(parent)) {
            for (const m of changed.below.get(parent)) {
                const y = m2y.get(m);
                if (!(y && y.parent === yParent && live(y))) out.push(`${path}/${m.name}: mapping`);
                else compareOne(m, y, `${path}/${m.name}`, out, changed);
            }
            return;
        }
        const models = [...parent.getChildren()].filter((m) => m.is('element'));
        const ys = yParent.toArray().filter((y) => y instanceof Y.XmlElement);
        if (models.length !== ys.length) out.push(`${path}: children ${models.length} vs ${ys.length}`);
        models.forEach((m, i) => {
            const y = ys[i];
            if (y) compareOne(m, y, `${path}/${i}`, out, changed);
        });
    }

    /**
     * Lists the differences between a model element and its Yjs element. The mapping and the name of each
     * child of a changed container; the content only of the changed elements and those on a path.
     */
    function compareOne(m, y, at, out, changed) {
        if (y2m.get(y) !== m) out.push(`${at}: mapping`);
        if (y.getAttribute(NAME) !== m.name) out.push(`${at}: name ${m.name} vs ${y.getAttribute(NAME)}`);
        if (!onPath(changed, m)) return;
        if (key(attrsOf(m)) !== key(blockAttrsFromY(y))) out.push(`${at}: attrs m=${JSON.stringify(attrsOf(m))} y=${JSON.stringify(blockAttrsFromY(y))}`);
        if (isText(m)) {
            const ytext = y.get(0);
            const a = modelUnits(m);
            const b = ytext instanceof Y.XmlText ? yUnits(ytext) : [];
            if (a.length !== b.length || a.some((u, k) => !sameUnit(u, b[k]))) out.push(`${at}: text`);
        } else {
            if ([...m.getChildren()].some((c) => !c.is('element'))) out.push(`${at}: text in container ${m.name}`);
            compare(m, y, at, out, changed);
        }
    }

    return {
        destroy() {
            active = false;
            if (hooks.current === fixers) hooks.current = null;
            clearTimeout(fixTimer);
            yfrag.unobserveDeep(onY);
            doc.off('afterTransaction', onAfterTransaction);
            model.document.off('change', onModel);
            model.off('applyOperation', onSplit);
            model.off('applyOperation', onOperation);
        },
        /** The origin of the writes that are not the user's edits (see bind()). */
        systemOrigin,
        /**
         * Returns a Yjs relative position for a model position in a text container, or null.
         * A relative position stays at the same character when other users edit before it. assoc -1:
         * the position stays before text that is inserted at it (the end of a range).
         */
        toRelative(position, assoc = 0) {
            const block = position.parent;
            if (!attached(block) || !block.is('element') || !isText(block)) return null;
            const yel = m2y.get(block);
            const ytext = live(yel) ? yel.get(0) : null;
            if (!(ytext instanceof Y.XmlText)) return null;
            return Y.createRelativePositionFromTypeIndex(ytext, Math.min(position.offset, ytext.length), assoc);
        },
        /**
         * True when the character of a relative position is deleted: a member deleted it, or the
         * binding wrote it again in another block (Enter, a moved block).
         */
        isDeleted(relative) {
            if (!relative?.item) return false;
            try {
                return Y.getItem(doc.store, relative.item).deleted;
            } catch {
                return true;
            }
        },
        /** Returns the model position of a Yjs relative position, or null if its block is gone. */
        fromRelative(relative) {
            // No position: a member's selection on a widget (a nested entry, an image) has no text position.
            if (!relative) return null;
            const absolute = Y.createAbsolutePositionFromRelativePosition(relative, doc);
            if (!absolute || !(absolute.type instanceof Y.XmlText)) return null;
            const block = y2m.get(absolute.type.parent);
            if (!attached(block)) return null;
            return model.createPositionAt(block, Math.min(absolute.index, block.maxOffset));
        },
        /** The text blocks of the field in the editor now, with their Yjs text: [{ block, ytext }] (author colors). */
        textBlocks() {
            const out = [];
            const walk = (yParent) => {
                for (const y of yParent.toArray()) {
                    if (!(y instanceof Y.XmlElement)) continue;
                    const first = y.get(0);
                    const block = y2m.get(y);
                    if (first instanceof Y.XmlText) {
                        if (attached(block) && isText(block)) out.push({ block, ytext: first });
                    } else {
                        walk(y);
                    }
                }
            };
            walk(yfrag);
            return out;
        },
        check: () => compareAll(),
        /** For the binding tests (tests/binding). */
        testing: {
            /** True while this client holds a post-fix that it has not written (see isLeader). */
            pending: () => pendingFix,
            /** Writes a held post-fix now. */
            flush: () => flush(),
            /** How many times the binding built the field again from Yjs. */
            rebuilds: () => rebuilds,
        },
    };
}
