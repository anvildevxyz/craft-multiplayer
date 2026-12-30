// Anchored comments: a comment on selected text in a CKEditor field. The comment is a normal Craft
// element comment (the server creates it with Craft's comment service); the plugin keeps its anchor
// (comment-anchors.js) in its own table. Nothing goes into the editor's model: the saved HTML never
// has anchor markup.
//
//   - A selection in a bound CKEditor field shows the button "Comment" (keyboard: Ctrl+Alt+M). Its box
//     posts the comment and its anchor (POST comments).
//   - The page loads the anchors of each element that has a scope here (POST comments/anchors). The
//     server message `comments` (a new, edited or deleted comment) loads them again.
//   - A marker in the margin of a bound editor shows each anchored comment. A click on it shows the
//     text and opens the comment in a popover.
//   - A click on a comment in Craft's activity list (`[data-activity-comment][data-activity-event]`)
//     highlights its text and scrolls to it. Each form scan of cp.js adds the quote to the anchored
//     comments in the list (decorate()).

import { anchorOf, findAnchor, MAX_QUOTE, MAX_WORK } from './comment-anchors.js';
import { actionUrl, postJson } from './channels.js';
import { layerOf, rangeRects } from './awareness.js';
import { place } from './author-view.js';
import { EMBED } from './editor-authors.js';
import { revealTab } from './follow.js';
import { clip, t } from './i18n.js';
import { fieldKey, splitKey } from './policy.js';
import { labelled, showNotice } from './presence-ui.js';
import { PAGE_SCOPE } from './renderers.js';

const textOrNull = (value) => (typeof value === 'string' && value !== '' ? value : null);

const LAYER = 'mp-comment-layer';
const MARKERS = 'mp-comment-markers';
// The width of a marker and the space between two markers on one line, in pixels.
const MARKER = 18;
// The time to collect the server messages `comments` of quick changes before the anchors load again (ms).
const RELOAD_DELAY = 300;
const COMMENT = '[data-activity-comment][data-activity-event]';
// Clicks on these parts of a comment are Craft's own (the actions menu, a link, the edit box).
const OWN_PARTS = 'a, button, craft-button, craft-action-menu, textarea, input, [role="menu"]';
// Craft's longest comment (ActivityCommentRequest::MaxLength).
const MAX_MARKDOWN = 10000;
// The shortest time between two searches for the text of an orphaned comment (ms): each edit changes the
// editor's text, and one search can compare the quote with many places.
const ORPHAN_WAIT = 3000;
// The quote searches of all anchors take at most about MAX_WORK steps in this time (ms): an element
// with many comments whose text changed does not stop the page. The other anchors wait.
const SEARCH_WINDOW = 100;

/**
 * The text of an editor: the text of each block that is not empty, joined by "\n", and its blocks:
 * [{ block, start }]. A soft break is "\n", another inline element one character.
 */
export function editorText(editor) {
    const { schema } = editor.model;
    const blocks = [];
    let text = '';
    const walk = (element) => {
        for (const child of element.getChildren()) {
            if (!child.is('element')) continue;
            if (!schema.checkChild(child, '$text')) {
                walk(child);
                continue;
            }
            const own = [...child.getChildren()].map((node) => (node.is('$text') ? node.data : node.name === 'softBreak' ? '\n' : EMBED)).join('');
            if (!own) continue;
            if (blocks.length) text += '\n';
            blocks.push({ block: child, start: text.length, length: own.length });
            text += own;
        }
    };
    walk(editor.model.document.getRoot());
    return { text, blocks };
}

// The text of each editor, until its model changes: the button, the highlight and the list read it often.
const texts = new WeakMap();
function textOf(editor) {
    const { version } = editor.model.document;
    let cached = texts.get(editor);
    if (cached?.version !== version) texts.set(editor, (cached = { version, map: editorText(editor) }));
    return cached.map;
}

/** The text index of a model position, or null when its block is not in the text (an empty block). */
function indexOf({ blocks }, position) {
    const entry = blocks.find(({ block }) => block === position.parent);
    return entry ? entry.start + position.offset : null;
}

/** The model position of a text index: the end of a range stays in the block before a "\n". */
function positionOf(editor, { blocks }, index, end) {
    const entry = end ? blocks.find(({ start, length }) => index <= start + length) : blocks.findLast(({ start }) => start <= index);
    return entry ? editor.model.createPositionAt(entry.block, Math.min(Math.max(index - entry.start, 0), entry.length)) : null;
}

/**
 * The live range of a model range: Yjs relative positions that stay on the same characters while the
 * members edit before or in the range. { start, end }, each null outside a text block. The end does not
 * grow with text that a member types right after it.
 */
export function toLive(binding, start, end) {
    return { start: binding.toRelative(start), end: binding.toRelative(end, -1) };
}

/**
 * The model range of a live range: { start, end }, or null when its text is gone or a character at its
 * ends is deleted (then text that replaced it would be outside the range: the quote finds the text again).
 */
export function fromLive(binding, live) {
    if (binding.isDeleted(live.start) || binding.isDeleted(live.end)) return null;
    const start = live.start && binding.fromRelative(live.start);
    const end = live.end && binding.fromRelative(live.end);
    return start && end && start.isBefore(end) ? { start, end } : null;
}

/**
 * The place of a new marker on its line: the number of markers that are on the same line (less than one
 * marker height away) before it. Adds its top to `tops`, the tops of the markers of one layer.
 */
export function markerSlot(tops, top) {
    const slot = tops.filter((other) => Math.abs(other - top) < MARKER).length;
    tops.push(top);
    return slot;
}

/** The model positions of the text from..to of an editor's text: { start, end }. */
const rangeOf = (editor, map, from, to) => ({ start: positionOf(editor, map, from, false), end: positionOf(editor, map, to, true) });

/** The client rectangles of the text from..to of an editor's text. */
function rectsOf(editor, map, from, to) {
    const { start, end } = rangeOf(editor, map, from, to);
    return rangeRects(editor, start, end);
}

/**
 * The box for a new comment on a quote, next to `near` (the rectangle of the editor): a text area with
 * Craft's mention picker (`mentions`: its URL), "Cancel" and "Comment". save(markdown) posts the
 * comment and rejects when it was not saved. onClose() runs when the box closes. Returns its element.
 */
function commentBox({ quote, mentions, near, save, onClose }) {
    const id = `mp-comment-${Math.random().toString(36).slice(2)}`;
    const title = t('Comment on “{text}”', { text: clip(quote, 60) });

    const box = document.createElement('div');
    box.className = 'mp-comment-box';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', title);
    const heading = document.createElement('p');
    heading.className = 'mp-comment-box__quote';
    heading.textContent = title;
    const label = document.createElement('label');
    label.className = 'visually-hidden';
    label.htmlFor = id;
    label.textContent = t('Comment');
    const area = document.createElement('textarea');
    area.id = id;
    area.rows = 3;
    area.maxLength = MAX_MARKDOWN;
    area.placeholder = t('Type @ to mention someone.');
    // Craft's mention picker, as in its own comment box.
    const expander = document.createElement('craft-text-expander');
    expander.setAttribute('for', id);
    expander.triggers = [{ trigger: '@', boundary: 'whitespace', label: t('Users'), source: mentions, limit: 10 }];
    const error = document.createElement('p');
    error.className = 'mp-comment-box__error';
    error.setAttribute('role', 'alert');
    const actions = document.createElement('div');
    actions.className = 'mp-comment-box__actions';
    const cancel = Object.assign(document.createElement('button'), { type: 'button', className: 'btn', textContent: t('Cancel') });
    const submit = Object.assign(document.createElement('button'), { type: 'button', className: 'btn submit', textContent: t('Comment') });
    actions.append(cancel, submit);
    box.append(heading, label, area, expander, error, actions);

    const close = () => {
        box.remove();
        onClose();
    };
    const send = async () => {
        const markdown = area.value.trim();
        if (!markdown || submit.disabled) return;
        submit.disabled = true;
        error.textContent = '';
        try {
            await save(markdown);
            // Not a box that the end of the session removed.
            if (box.isConnected) close();
        } catch (failure) {
            // The server's reason (the comment limit of the element): a new try cannot help there.
            error.textContent = failure?.reason ?? t('The comment was not saved. Try again.');
            submit.disabled = false;
        }
    };
    cancel.addEventListener('click', close);
    submit.addEventListener('click', send);
    box.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && !event.defaultPrevented) {
            event.stopPropagation();
            close();
        } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            send();
        }
    });

    box.style.left = `${Math.max(8, Math.min(near.left, innerWidth - 340))}px`;
    box.style.top = `${Math.max(8, Math.min(near.top + 8, innerHeight - 220))}px`;
    document.body.append(box);
    area.focus();
    return box;
}

/**
 * The popover of one comment: its author and its text, with "Close". close() runs on "Close" and on
 * Escape. Returns { el, fill(label, name, html), placeAt(rect) }.
 */
function commentPop(close) {
    const el = document.createElement('div');
    el.className = 'mp-comment-pop';
    el.setAttribute('role', 'dialog');
    el.tabIndex = -1;
    const author = document.createElement('p');
    author.className = 'mp-comment-pop__author';
    const body = document.createElement('div');
    body.className = 'mp-comment-pop__body';
    const button = Object.assign(document.createElement('button'), { type: 'button', className: 'btn', textContent: t('Close') });
    button.addEventListener('click', close);
    el.addEventListener('keydown', (event) => {
        if (event.key !== 'Escape') return;
        event.stopPropagation();
        close();
    });
    el.append(author, body, button);
    let shown = null;
    return {
        el,
        /** Puts the author and the newest text of the comment into the popover (also after an edit). */
        fill(label, name, html) {
            el.setAttribute('aria-label', label);
            author.textContent = name;
            // Craft's sanitized HTML of the comment (ActivityComments::render()).
            if (shown !== html) body.innerHTML = html ?? '';
            shown = html;
        },
        /** Puts the popover below a rectangle: its marker. */
        placeAt(rect) {
            el.style.left = `${Math.max(8, Math.min(rect.left - 300, innerWidth - 340))}px`;
            el.style.top = `${Math.max(8, Math.min(rect.bottom + 4, innerHeight - 200))}px`;
        },
    };
}

/** The anchored comments of a session. `context` is the page context of cp.js. */
export function anchoredComments(session, context) {
    const craft = context.craft ?? {};
    // The anchors by comment ID, the elements whose anchors the page loads (scope IDs), and their loads
    // (scope ID → promise; a failed load is gone, and the next scope() or reload tries again).
    const anchors = new Map();
    const scopes = new Set();
    const loaded = new Map();
    // The elements whose anchors changed (the server message `comments`), loaded again a moment later.
    const changedElements = new Set();
    let reloadTimer = null;
    let button = null;
    let box = null;
    let highlight = null;
    // The markers by comment ID, and the open popover: commentPop() with { id, marker }.
    const markers = new Map();
    let pop = null;
    // After destroy(), a frame or an answer that comes late changes nothing.
    let destroyed = false;
    // The steps of the quote searches since the start of the current SEARCH_WINDOW.
    let spent = { since: 0, work: 0 };

    /** The element of a scope, as Craft's comment requests name it. */
    function elementOf(scopeId) {
        // A shared draft, or the user's own provisional draft: Craft's request finds both by the draft
        // ID, and the comment's subject is the canonical element.
        if (scopeId === PAGE_SCOPE.id) return { elementId: context.canonicalId, siteId: context.siteId, ...(context.draftId ? { draftId: context.draftId } : {}) };
        return { elementId: Number(scopeId.slice('element:'.length)), siteId: context.siteId };
    }

    function load(scopeId) {
        scopes.add(scopeId);
        if (!loaded.has(scopeId)) {
            const done = postJson(craft, 'multiplayer/comments/anchors', elementOf(scopeId))
                .then((response) => {
                    if (!response.ok) throw new Error(String(response.status));
                    return response.json();
                })
                .then(({ anchors: list = [] }) => {
                    // A later load (the server message `comments`) has newer anchors.
                    if (destroyed || loaded.get(scopeId) !== done) return;
                    const before = new Map([...anchors].filter(([, anchor]) => anchor.scopeId === scopeId));
                    for (const id of before.keys()) anchors.delete(id);
                    // An anchor keeps its live range: the quote does not change with the comment's text.
                    for (const anchor of list) anchors.set(String(anchor.commentId), { ...anchor, scopeId, live: before.get(String(anchor.commentId))?.live });
                    changed();
                })
                .catch(() => {
                    if (loaded.get(scopeId) === done) loaded.delete(scopeId);
                });
            loaded.set(scopeId, done);
        }
        return loaded.get(scopeId);
    }

    /** The bound editor of an anchor, or null. */
    function bindingOf(anchor) {
        const key = fieldKey(anchor.scopeId, anchor.fieldPath);
        return [...session.bindings].find(([, entry]) => entry.field === key) ?? null;
    }

    /**
     * The range of an anchor in its live editor: { editable, entry, map, range } or { orphaned }, or {}
     * while the search waits (SEARCH_WINDOW). The result stays until the editor's text changes. An orphaned result stays for ORPHAN_WAIT (show()
     * drops it: the user asks for the text).
     */
    function locate(anchor) {
        const found = bindingOf(anchor);
        if (!found) return { orphaned: anchor.found === false };
        const [editable, entry] = found;
        const map = textOf(entry.editor);
        const { cache } = anchor;
        const waits = cache?.place.orphaned && cache.entry === entry && Date.now() - cache.at < ORPHAN_WAIT;
        if (cache?.map !== map && !waits) {
            if (Date.now() - spent.since >= SEARCH_WINDOW) spent = { since: Date.now(), work: 0 };
            if (spent.work >= MAX_WORK) {
                // Not found and not orphaned: a later render looks for the text.
                session.awareness.scheduleRender();
                return {};
            }
            const range = findAnchor(anchor, map.text, spent);
            anchor.cache = { map, entry, at: Date.now(), place: range ? { editable, entry, map, range } : { orphaned: true } };
        }
        return anchor.cache.place;
    }

    /** The selection of the focused bound editor: { editable, entry, map, from, to }, or null. */
    function selected() {
        for (const [editable, entry] of session.bindings) {
            const { editor } = entry;
            if (!editor.editing.view.document.isFocused || editor.isReadOnly) continue;
            const selection = editor.model.document.selection;
            if (selection.isCollapsed) return null;
            const range = selection.getFirstRange();
            const map = textOf(editor);
            const from = indexOf(map, range.start);
            const to = indexOf(map, range.end);
            if (from === null || to === null || to <= from || to - from > MAX_QUOTE || !map.text.slice(from, to).trim()) return null;
            return { editable, entry, map, from, to };
        }
        return null;
    }

    let queued = false;
    function updateButton() {
        if (queued) return;
        queued = true;
        requestAnimationFrame(() => {
            queued = false;
            if (destroyed) return;
            const current = box ? null : selected();
            const last = current && rectsOf(current.entry.editor, current.map, current.from, current.to).at(-1);
            if (!last) {
                button?.remove();
                return;
            }
            button ??= makeButton();
            button.style.left = `${Math.min(last.right + 4, innerWidth - 120)}px`;
            button.style.top = `${Math.max(last.top - 34, 4)}px`;
            if (!button.isConnected) document.body.append(button);
        });
    }

    function makeButton() {
        const el = document.createElement('button');
        el.type = 'button';
        el.className = 'mp-comment-add';
        el.textContent = t('Comment');
        el.setAttribute('aria-label', t('Comment on the selected text'));
        el.setAttribute('aria-keyshortcuts', 'Control+Alt+M');
        // The editor keeps its focus and its selection.
        el.addEventListener('pointerdown', (event) => event.preventDefault());
        el.addEventListener('click', () => {
            const current = selected();
            if (current) openBox(current);
        });
        return el;
    }

    function openBox({ editable, entry, map, from, to }) {
        button?.remove();
        const anchor = anchorOf(map.text, from, to);
        const { scope, path } = splitKey(entry.field);
        const scopeId = scope || PAGE_SCOPE.id;
        const element = elementOf(scopeId);
        const mentions = new URL(actionUrl(craft, 'elements/activity/mentions'));
        for (const [name, value] of Object.entries(element)) mentions.searchParams.set(name, String(value));
        box = commentBox({
            quote: anchor.quote,
            mentions: mentions.href,
            near: editable.getBoundingClientRect(),
            async save(markdown) {
                const response = await postJson(craft, 'multiplayer/comments', { ...element, markdown, fieldPath: path, ...anchor });
                if (!response.ok) {
                    const failure = new Error(String(response.status));
                    if (response.status === 422) failure.reason = textOrNull((await response.json().catch(() => null))?.message);
                    throw failure;
                }
                const { anchor: saved } = await response.json();
                // The session ended before the answer: the next session loads the anchor.
                if (destroyed) return;
                anchors.set(String(saved.commentId), { ...saved, scopeId });
                changed();
                showNotice(t('The comment is saved. It is in the activity of the element.'), { room: context.room });
            },
            onClose() {
                box = null;
                entry.editor.editing.view.focus();
            },
        });
    }

    /**
     * The model range of an anchor's text: { editable, entry, start, end }, or null. In the session the
     * range follows the edits of all members (`anchor.live`: Yjs relative positions); when it is gone,
     * the quote finds the text again (locate(): for an orphaned comment not on each edit).
     */
    function liveRange(anchor) {
        const found = bindingOf(anchor);
        if (!found) return null;
        const [editable, entry] = found;
        const live = anchor.live?.entry === entry ? fromLive(entry.binding, anchor.live) : null;
        if (live) return { editable, entry, ...live };
        const range = quoteRange(anchor);
        anchor.live = range ? { entry: range.entry, ...toLive(range.entry.binding, range.start, range.end) } : null;
        return range;
    }

    /** The model range of the shown highlight, or null. */
    const highlightRange = () => liveRange(highlight.anchor);

    /** The model range of an anchor's quote in its editor: { editable, entry, start, end }, or null. */
    function quoteRange(anchor) {
        const where = locate(anchor);
        if (!where.range) return null;
        const { start, end } = rangeOf(where.entry.editor, where.map, where.range.from, where.range.to);
        return start && end ? { editable: where.editable, entry: where.entry, start, end } : null;
    }

    /** Draws the highlight of the shown anchor. Returns its first mark, or null. */
    function drawHighlight() {
        if (!highlight) return null;
        highlight.layer?.replaceChildren();
        const range = highlightRange();
        if (!range) return null;
        const layer = layerOf(range.editable, true, LAYER);
        const origin = layer.getBoundingClientRect();
        const marks = rangeRects(range.entry.editor, range.start, range.end).map((rect) => {
            const mark = document.createElement('div');
            mark.className = 'mp-comment-mark';
            place(mark, rect.left - origin.left, rect.top - origin.top, rect.width, rect.height);
            return mark;
        });
        layer.replaceChildren(...marks);
        highlight.layer = layer;
        return marks[0] ?? null;
    }

    // The awareness render (each editor render, a window resize) draws the highlight again.
    const onRender = () => drawHighlight();
    /** Highlights an anchor's text and scrolls to it. Returns 'shown', 'orphaned' or 'elsewhere'. */
    function show(anchor) {
        hide();
        highlight = { anchor };
        // The user asks for the text: an orphaned comment gets a new search now, and the search does not wait.
        if (anchor.cache?.place.orphaned) anchor.cache = null;
        spent = { since: Date.now(), work: 0 };
        const range = liveRange(anchor);
        if (!range) {
            highlight = null;
            const { orphaned } = locate(anchor);
            showNotice(orphaned ? t('The commented text was removed.') : t('The commented text is not on this page.'), { room: context.room });
            return orphaned ? 'orphaned' : 'elsewhere';
        }
        revealTab(range.editable);
        (drawHighlight() ?? range.editable).scrollIntoView({ block: 'center' });
        session.awareness.addRenderer(onRender);
        return 'shown';
    }

    function hide() {
        if (!highlight) return;
        highlight.layer?.replaceChildren();
        session.awareness.removeRenderer(onRender);
        highlight = null;
    }

    /** After the anchors changed: the shown comment and the popover follow. */
    function syncShown() {
        if (highlight) {
            const fresh = anchors.get(String(highlight.anchor.commentId));
            if (fresh) highlight.anchor = fresh;
            else hide();
        }
        if (pop) {
            const fresh = anchors.get(pop.id);
            if (fresh) fillPop(fresh);
            else closePop(false);
        }
    }

    /** After the anchors changed: the shown comment, the popover, the markers and the list follow. */
    function changed() {
        syncShown();
        decorate();
    }

    /**
     * Forgets the anchors of the fields that are hidden for this page's user now: the quote, its
     * context and the comment's text are content of the field. The server leaves them out of a load
     * (CommentAnchors::forElement()); this is for a field that becomes hidden during the session.
     */
    function dropHidden() {
        const hidden = [...anchors].filter(([, anchor]) => session.protects(fieldKey(anchor.scopeId, anchor.fieldPath)) === 'hidden');
        for (const [id] of hidden) anchors.delete(id);
        if (hidden.length) changed();
    }
    // The server sets the user's protected fields in the member data: they change with a members event.
    const onMembers = (event) => {
        if (event.detail?.room === context.room) dropHidden();
    };

    /**
     * Forgets the scopes of closed slideouts, with their anchors and loads: a session can open many
     * nested entries. Returns true when a scope went.
     */
    function dropClosedScopes() {
        const open = new Set([...session.slideouts.values()].map(({ scope }) => scope.id));
        const closed = [...scopes].filter((scopeId) => scopeId !== PAGE_SCOPE.id && !open.has(scopeId));
        for (const scopeId of closed) {
            scopes.delete(scopeId);
            loaded.delete(scopeId);
            for (const [id, anchor] of anchors) if (anchor.scopeId === scopeId) anchors.delete(id);
        }
        return closed.length > 0;
    }

    /**
     * Loads the anchors again after the server message `comments`: of the scopes of that element, or of
     * every scope when none is the element (a nested entry's scope can have the ID of a draft's copy).
     */
    function reload() {
        reloadTimer = null;
        const all = [...scopes];
        const match = all.filter((scopeId) => changedElements.has(elementOf(scopeId).elementId));
        changedElements.clear();
        for (const scopeId of match.length ? match : all) {
            loaded.delete(scopeId);
            load(scopeId);
        }
    }

    /** The server message `comments`: the reloads of quick changes are one request for each scope. */
    function onCommentsChanged(elementId) {
        changedElements.add(elementId);
        reloadTimer ??= setTimeout(reload, RELOAD_DELAY);
    }

    const nameOf = (anchor) => anchor.author || t('Someone');
    const labelOf = (anchor) => t('Comment by {name}', { name: nameOf(anchor) });

    function makeMarker(id) {
        const el = document.createElement('button');
        el.type = 'button';
        el.className = 'mp-comment-marker';
        el.addEventListener('click', (event) => {
            event.stopPropagation();
            const anchor = anchors.get(id);
            if (!anchor || show(anchor) !== 'shown') return;
            openPop(anchor, el);
        });
        return el;
    }

    /**
     * Draws a marker next to the first line of each anchored comment's text (an awareness renderer).
     * It reads all the places first and then moves the markers: one layout for each render.
     */
    function drawMarkers() {
        if (destroyed) return;
        const layers = new Map();
        const wanted = [];
        for (const [id, anchor] of anchors) {
            const range = liveRange(anchor);
            const first = range && rangeRects(range.entry.editor, range.start, range.end)[0];
            if (!first) continue;
            let layer = layers.get(range.editable);
            if (!layer) {
                const el = layerOf(range.editable, true, MARKERS);
                const origin = el.getBoundingClientRect();
                // Right of the editable, in the margin.
                layer = { el, origin, left: range.editable.getBoundingClientRect().right - origin.left + 4, tops: [] };
                layers.set(range.editable, layer);
            }
            const top = Math.round(first.top - layer.origin.top);
            wanted.push({ id, anchor, layer, top, slot: markerSlot(layer.tops, top) });
        }
        for (const { el } of layers.values()) el.removeAttribute('aria-hidden');
        const seen = new Set();
        for (const { id, anchor, layer, top, slot } of wanted) {
            let marker = markers.get(id);
            if (!marker) markers.set(id, (marker = makeMarker(id)));
            const label = labelOf(anchor);
            if (marker.getAttribute('aria-label') !== label) labelled(marker, label);
            place(marker, layer.left + slot * MARKER, top, MARKER, MARKER);
            if (marker.parentNode !== layer.el) layer.el.append(marker);
            seen.add(id);
        }
        for (const [id, marker] of markers) {
            if (seen.has(id)) continue;
            marker.remove();
            markers.delete(id);
        }
        // The popover stays next to its marker, and goes with it.
        if (pop && markers.get(pop.id) !== pop.marker) closePop(false);
        placePop();
    }

    /** Opens a comment next to its marker: its author and its text. */
    function openPop(anchor, marker) {
        closePop(false);
        pop = { ...commentPop(() => closePop(true)), id: String(anchor.commentId), marker };
        document.body.append(pop.el);
        fillPop(anchor);
        placePop();
        pop.el.focus();
    }

    const fillPop = (anchor) => pop.fill(labelOf(anchor), nameOf(anchor), anchor.html);

    /** Keeps the popover below its marker (a render, a scroll). */
    const placePop = () => pop?.placeAt(pop.marker.getBoundingClientRect());

    function closePop(focusMarker) {
        if (!pop) return;
        pop.el.remove();
        if (focusMarker && pop.marker.isConnected) pop.marker.focus();
        pop = null;
    }

    /** Adds the quote of each anchored comment, and a note when its text is gone. */
    function decorate() {
        if (dropClosedScopes()) syncShown();
        for (const article of document.querySelectorAll(COMMENT)) {
            const anchor = anchors.get(article.dataset.activityEvent);
            if (!anchor) {
                // The anchor went (its field is hidden now): the comment is a normal comment again.
                article.querySelector('.mp-comment-quote')?.remove();
                continue;
            }
            let note = article.querySelector('.mp-comment-quote');
            if (!note) {
                // A button: the keyboard reaches it, and Enter and Space show the text as a click does.
                note = document.createElement('button');
                note.type = 'button';
                note.className = 'mp-comment-quote';
                (article.querySelector('.activity-timeline__body') ?? article).append(note);
            }
            // The text is there while the live range holds.
            const orphaned = !liveRange(anchor) && locate(anchor).orphaned === true;
            const text = orphaned
                ? t('The commented text was removed.')
                : t('On “{text}”', { text: clip(anchor.quote, 80) });
            if (note.textContent !== text) note.textContent = text;
            note.classList.toggle('mp-comment-quote--orphaned', orphaned);
        }
        // A form scan follows a change of the page (a tab, a slideout, a field that opens): the markers move.
        session.awareness.scheduleRender();
    }

    const onClick = (event) => {
        // A click of a script (revealTab() opens a tab with one) is not the user's.
        if (!event.isTrusted) return;
        // A click on the highlight, a marker or the popover keeps them.
        const own = event.target.closest?.(`.${LAYER}, .${MARKERS}, .mp-comment-pop`);
        if (pop && !own) closePop(false);
        const article = event.target.closest?.(COMMENT);
        if (!article) {
            if (highlight && !own) hide();
            return;
        }
        if (!event.target.closest('.mp-comment-quote') && event.target.closest(OWN_PARTS)) return;
        const anchor = anchors.get(article.dataset.activityEvent);
        if (anchor) show(anchor);
    };
    const onKey = (event) => {
        // Escape in the open comment closes only the comment (its own handler): this listener runs first.
        if (event.key === 'Escape' && highlight && !pop?.el.contains(event.target)) hide();
        // Ctrl+Alt+M (also Cmd+Alt+M) in an editor: the box for the selection, as the button opens it.
        // Not AltGr+M: Windows sends it as Ctrl+Alt+M, and it types a character on some keyboards.
        if (event.code === 'KeyM' && event.altKey && (event.ctrlKey || event.metaKey) && !event.getModifierState('AltGraph') && !box) {
            const current = selected();
            if (current) {
                event.preventDefault();
                event.stopPropagation();
                openBox(current);
            }
        }
    };
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('multiplayer:members', onMembers);
    session.awareness.addRenderer(drawMarkers);
    session.transport.onServer('comments', (message) => {
        if (!destroyed) onCommentsChanged(Number(message.elementId));
    });
    // The popover and the "Comment" button have fixed places: a scroll moves their marker and selection.
    const onScroll = () => {
        placePop();
        updateButton();
    };
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    document.addEventListener('selectionchange', updateButton);
    document.addEventListener('focusin', updateButton);
    document.addEventListener('focusout', updateButton);
    load(PAGE_SCOPE.id);

    return {
        /** Loads the anchors of a new scope (a slideout). */
        scope(scopeId) {
            load(scopeId);
        },
        decorate,
        /** The markers: [{ commentId, label }]. For the tests. */
        markers: () => [...markers].map(([commentId, marker]) => ({ commentId: Number(commentId), label: marker.getAttribute('aria-label') })),
        /** Shows the text of a comment, as a click on it does: 'shown', 'orphaned', 'elsewhere' or 'missing'. */
        async show(commentId) {
            await Promise.all(loaded.values());
            const anchor = anchors.get(String(commentId));
            return anchor ? show(anchor) : 'missing';
        },
        /** The text that the highlight shows now, or null. For the tests. */
        highlighted() {
            const range = highlight && highlightRange();
            if (!range) return null;
            const map = textOf(range.entry.editor);
            return map.text.slice(indexOf(map, range.start), indexOf(map, range.end));
        },
        destroy() {
            destroyed = true;
            document.removeEventListener('click', onClick, true);
            document.removeEventListener('keydown', onKey, true);
            document.removeEventListener('multiplayer:members', onMembers);
            document.removeEventListener('selectionchange', updateButton);
            document.removeEventListener('focusin', updateButton);
            document.removeEventListener('focusout', updateButton);
            hide();
            closePop(false);
            clearTimeout(reloadTimer);
            document.removeEventListener('scroll', onScroll, { capture: true });
            session.awareness.removeRenderer(drawMarkers);
            for (const marker of markers.values()) marker.remove();
            button?.remove();
            box?.remove();
            for (const note of document.querySelectorAll('.mp-comment-quote')) note.remove();
            for (const editable of session.bindings.keys()) {
                layerOf(editable, false, LAYER)?.remove();
                layerOf(editable, false, MARKERS)?.remove();
            }
        },
    };
}
