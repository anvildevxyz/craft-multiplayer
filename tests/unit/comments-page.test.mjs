// Anchored comments on a page (resources/js/comments.js) on a small fake DOM and a fake editor:
// the box, the "Comment" button, the quote in Craft's activity list, and the loads of the anchors.
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

const COMMENT = '[data-activity-comment][data-activity-event]';
let active = null;

/** A fake element: children, attributes, listeners, and the selectors that comments.js uses. */
function el(tag = 'div') {
    const attrs = {};
    const listeners = {};
    const node = {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        children: [],
        parentNode: null,
        style: {},
        dataset: {},
        className: '',
        get parentElement() {
            return node.parentNode;
        },
        get isConnected() {
            for (let n = node; n; n = n.parentNode) if (n === document.body) return true;
            return false;
        },
        setAttribute: (name, value) => (attrs[name] = String(value)),
        getAttribute: (name) => attrs[name] ?? null,
        removeAttribute: (name) => delete attrs[name],
        append(...items) {
            for (const item of items) {
                if (typeof item === 'string') {
                    node.children.push({ nodeType: 3, text: item });
                    continue;
                }
                item.remove();
                item.parentNode = node;
                node.children.push(item);
            }
        },
        prepend(...items) {
            const rest = node.children;
            node.children = [];
            node.append(...items);
            node.children.push(...rest);
        },
        replaceChildren(...items) {
            for (const child of node.children) child.parentNode = null;
            node.children = [];
            node.append(...items);
        },
        remove() {
            if (!node.parentNode) return;
            node.parentNode.children = node.parentNode.children.filter((child) => child !== node);
            node.parentNode = null;
        },
        addEventListener: (type, fn) => (listeners[type] ??= []).push(fn),
        fire(type, event = {}) {
            for (const fn of listeners[type] ?? []) fn({ type, target: node, preventDefault() {}, stopPropagation() {}, ...event });
        },
        click: () => node.fire('click'),
        get textContent() {
            return node.children.map((child) => (child.nodeType === 3 ? child.text : child.textContent)).join('');
        },
        set textContent(text) {
            node.replaceChildren(String(text));
        },
        classList: {
            contains: (name) => node.className.split(' ').includes(name),
            add: (name) => node.classList.contains(name) || (node.className = `${node.className} ${name}`.trim()),
            remove: (name) => (node.className = node.className.split(' ').filter((n) => n !== name).join(' ')),
            toggle: (name, on) => (on ? node.classList.add(name) : node.classList.remove(name)),
        },
        matches: (selector) =>
            selector.split(',').some((part) => {
                const one = part.trim();
                if (one === COMMENT) return 'activityComment' in node.dataset && 'activityEvent' in node.dataset;
                if (one.startsWith('.')) return one.slice(1).split('.').every((name) => node.classList.contains(name));
                return /^[a-z-]+$/.test(one) && node.tagName === one.toUpperCase();
            }),
        closest(selector) {
            for (let n = node; n; n = n.parentNode) if (n.matches(selector)) return n;
            return null;
        },
        contains(other) {
            for (let n = other; n; n = n.parentNode) if (n === node) return true;
            return false;
        },
        querySelectorAll(selector) {
            if (selector.startsWith(':scope > ')) return node.children.filter((child) => child.nodeType === 1 && child.matches(selector.slice(9)));
            const out = [];
            const walk = (parent) => {
                for (const child of parent.children) {
                    if (child.nodeType !== 1) continue;
                    if (child.matches(selector)) out.push(child);
                    walk(child);
                }
            };
            walk(node);
            return out;
        },
        querySelector: (selector) => node.querySelectorAll(selector)[0] ?? null,
        focus: () => (active = node),
        blur() {},
        scrollIntoView() {},
        getBoundingClientRect: () => ({ left: 0, top: 0, right: 500, bottom: 300, width: 500, height: 300 }),
    };
    return node;
}

// The page: the listeners of the document, the frames, and the rectangles of the selected text.
const listeners = new Map();
const frames = [];
let rects = [];
const fire = (type, event = {}) => {
    for (const fn of [...(listeners.get(type) ?? [])]) fn({ type, isTrusted: true, preventDefault() {}, stopPropagation() {}, getModifierState: () => false, ...event });
};
const frame = () => frames.splice(0).forEach((fn) => fn());
globalThis.window = {};
globalThis.history = { state: null };
globalThis.location = { href: 'https://example.test/admin/entries/1' };
globalThis.innerWidth = 1200;
globalThis.innerHeight = 800;
globalThis.getComputedStyle = () => ({ position: 'relative' });
globalThis.requestAnimationFrame = (fn) => frames.push(fn);
globalThis.document = {
    head: el('head'),
    body: el('body'),
    createElement: el,
    createRange: () => ({ setStart() {}, setEnd() {}, getClientRects: () => rects }),
    getElementById: () => null,
    querySelector: (selector) => document.body.querySelector(selector),
    querySelectorAll: (selector) => document.body.querySelectorAll(selector),
    addEventListener: (type, fn) => listeners.set(type, (listeners.get(type) ?? new Set()).add(fn)),
    removeEventListener: (type, fn) => listeners.get(type)?.delete(fn),
    get activeElement() {
        return active;
    },
};

const { anchoredComments } = await import('../../resources/js/comments.js');

/** Lets the answers of the requests run. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/**
 * A session with one bound CKEditor field (`fields.body`) of one paragraph, and its anchored comments.
 * `stored` are the anchors of each element ID on the server. The requests are in `calls`; `answer`
 * can replace the answer of a request.
 */
async function page({ text = 'The black cat sleeps.', stored = {}, answer = () => null } = {}) {
    document.body.replaceChildren();
    listeners.clear();
    frames.length = 0;
    rects = [];
    const calls = [];
    globalThis.fetch = (url, init) => {
        const call = { path: new URL(url).pathname.replace('/actions/', ''), body: JSON.parse(init.body) };
        calls.push(call);
        return answer(call) ?? Promise.resolve({ ok: true, json: async () => ({ anchors: stored[call.body.elementId] ?? [] }) });
    };

    const position = (parent, offset) => ({ parent, offset, isBefore: (other) => offset < other.offset });
    const paragraph = { name: 'paragraph', is: (type) => type === 'element', getChildren: () => [{ data: paragraph.text, is: (type) => type === '$text' }], text };
    const root = { is: (type) => type === 'element', getChildren: () => [paragraph] };
    const model = { version: 1, selection: { isCollapsed: true, getFirstRange: () => null }, getRoot: () => root };
    const editor = {
        isReadOnly: false,
        model: { schema: { checkChild: (element) => element === paragraph }, document: model, createPositionAt: position },
        editing: {
            mapper: { toViewPosition: (p) => p },
            view: { document: { isFocused: false }, domConverter: { viewPositionToDom: (p) => p }, focus() {} },
        },
    };
    const host = el();
    const editable = el();
    host.append(editable);
    document.body.append(host);
    const binding = { toRelative: (p) => p, fromRelative: (p) => p, isDeleted: () => false };
    const serverListeners = [];
    const hiddenFields = new Set();
    const renderers = new Set();
    const session = {
        bindings: new Map([[editable, { field: 'fields.body', editor, binding }]]),
        slideouts: new Map(),
        awareness: { addRenderer: (fn) => renderers.add(fn), removeRenderer: (fn) => renderers.delete(fn), scheduleRender() {} },
        transport: { onServer: (type, fn) => type === 'comments' && serverListeners.push(fn) },
        // The fields that the field layout hides from this page's user (cp.js: protects()).
        protects: (key) => (hiddenFields.has(key) ? 'hidden' : null),
    };
    const comments = anchoredComments(session, { craft: { actionUrl: 'https://example.test/actions', csrfTokenValue: 'x' }, canonicalId: 1, siteId: 1, room: 'r' });
    await settle();
    return {
        comments,
        session,
        calls,
        /** Selects the text from..to of the paragraph in the focused editor. */
        select(from, to) {
            editor.editing.view.document.isFocused = true;
            model.selection = { isCollapsed: false, getFirstRange: () => ({ start: position(paragraph, from), end: position(paragraph, to) }) };
        },
        /** A member changes the text of the paragraph. */
        type(next) {
            paragraph.text = next;
            model.version++;
        },
        /** A comment in Craft's activity list. */
        article(commentId) {
            const article = el('article');
            article.dataset.activityComment = '';
            article.dataset.activityEvent = String(commentId);
            document.body.append(article);
            return article;
        },
        serverSays: (message) => serverListeners.forEach((fn) => fn(message)),
        /** The server hides a field from this page's user: the member data of the room changes. */
        hideField(key, room = 'r') {
            hiddenFields.add(key);
            fire('multiplayer:members', { detail: { room, members: [] } });
        },
        /** An awareness render: the markers and the highlight are drawn again. */
        render: () => renderers.forEach((fn) => fn(new Map())),
        /** Ctrl+Alt+M in the editor. */
        shortcut: (extra = {}) => fire('keydown', { code: 'KeyM', key: 'm', altKey: true, ctrlKey: true, target: editable, ...extra }),
    };
}

const box = () => document.querySelector('.mp-comment-box');
const quoteOf = (article) => article.querySelector('.mp-comment-quote')?.textContent ?? null;
const saved = (commentId) => ({ ok: true, json: async () => ({ anchor: { commentId, fieldPath: 'fields.body', quote: 'black cat', prefix: 'The ', suffix: ' sleeps.' } }) });

/** Opens the box for "black cat", types a comment and sends it. */
function send(p) {
    p.select(4, 13);
    p.shortcut();
    box().querySelector('textarea').value = 'A note';
    box().querySelector('.submit').click();
}

test('a sent comment closes the box, and shows its quote in the activity list and a notice', async (context) => {
    // The notice has a timer.
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const p = await page({ answer: (call) => (call.path === 'multiplayer/comments' ? Promise.resolve(saved(5)) : null) });
    const article = p.article(5);
    send(p);
    assert.deepEqual(p.calls.at(-1).body, { elementId: 1, siteId: 1, markdown: 'A note', fieldPath: 'fields.body', quote: 'black cat', prefix: 'The ', suffix: ' sleeps.' });
    await settle();
    assert.equal(box(), null);
    assert.equal(quoteOf(article), 'On “black cat”');
    // The list of the notices is new on this page: it gets its first notice a moment later.
    context.mock.timers.tick(100);
    assert.equal(document.querySelector('.mp-notice')?.textContent, 'The comment is saved. It is in the activity of the element.');
    p.comments.destroy();
    assert.equal(quoteOf(article), null, 'the end of the session removes the quote');
});

test('an answer that comes after the session ended changes nothing', async () => {
    let answerNow = null;
    const p = await page({ answer: (call) => (call.path === 'multiplayer/comments' ? new Promise((resolve) => (answerNow = resolve)) : null) });
    const article = p.article(5);
    send(p);
    p.comments.destroy();
    answerNow(saved(5));
    await settle();
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(quoteOf(article), null, 'no quote that nothing removes');
    assert.equal(document.querySelector('.mp-notice'), null);
});

test('the "Comment" button stays at the selection when the page scrolls', async () => {
    const p = await page();
    p.select(4, 13);
    rects = [{ left: 100, right: 160, top: 300, width: 60, height: 18 }];
    fire('selectionchange');
    frame();
    const button = document.querySelector('.mp-comment-add');
    assert.equal(button.style.top, '266px');
    rects = [{ left: 100, right: 160, top: 120, width: 60, height: 18 }];
    fire('scroll');
    frame();
    assert.equal(button.style.top, '86px');
    p.comments.destroy();
});

test('the page looks for the text of an orphaned comment again only after a pause, or when the user asks', async () => {
    mock.timers.enable({ apis: ['Date'] });
    try {
        const anchor = { commentId: 7, fieldPath: 'fields.body', quote: 'black cat', prefix: 'The ', suffix: ' sleeps.' };
        const p = await page({ text: 'The dog sleeps.', stored: { 1: [anchor] } });
        const article = p.article(7);
        p.comments.decorate();
        assert.equal(quoteOf(article), 'The commented text was removed.');
        // Each edit changes the text: the search does not run for each one.
        p.type('The black cat sleeps.');
        p.comments.decorate();
        assert.equal(quoteOf(article), 'The commented text was removed.');
        mock.timers.tick(3001);
        p.comments.decorate();
        assert.equal(quoteOf(article), 'On “black cat”');

        // A click on the comment looks for the text at once.
        const q = await page({ text: 'The dog sleeps.', stored: { 1: [anchor] } });
        q.comments.decorate();
        q.type('The black cat sleeps.');
        assert.equal(await q.comments.show(7), 'shown');
        q.comments.destroy();
        p.comments.destroy();
    } finally {
        mock.timers.reset();
    }
});

test('the anchors of a closed slideout go: a later change loads only the open scopes', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
        const p = await page({ stored: { 9: [{ commentId: 3, fieldPath: 'fields.note', quote: 'x' }] } });
        const panel = {};
        p.session.slideouts.set(panel, { scope: { id: 'element:9' } });
        p.comments.scope('element:9');
        await settle();
        assert.deepEqual(p.calls.map((call) => call.body.elementId), [1, 9]);
        const article = p.article(3);
        p.comments.decorate();
        assert.equal(quoteOf(article), 'On “x”');

        p.session.slideouts.delete(panel);
        article.querySelector('.mp-comment-quote').remove();
        p.comments.decorate();
        assert.equal(quoteOf(article), null, 'the anchors of the closed slideout are gone');
        // A change of an element that is no scope loads every scope again.
        p.serverSays({ elementId: 55 });
        mock.timers.tick(300);
        await settle();
        assert.deepEqual(p.calls.map((call) => call.body.elementId), [1, 9, 1]);
        p.comments.destroy();
    } finally {
        mock.timers.reset();
    }
});

test('Ctrl+Alt+M opens the comment box; AltGr+M (a character on some keyboards) does not', async () => {
    const p = await page();
    p.select(4, 13);
    p.shortcut({ getModifierState: (key) => key === 'AltGraph' });
    assert.equal(box(), null);
    p.shortcut();
    assert.ok(box());
    assert.equal(box().getAttribute('aria-label'), 'Comment on “black cat”');
    p.comments.destroy();
});

test('the quote in the activity list is a button: a click or the keyboard shows the text', async () => {
    const p = await page({ stored: { 1: [{ commentId: 7, fieldPath: 'fields.body', quote: 'black cat', prefix: 'The ', suffix: ' sleeps.' }] } });
    const article = p.article(7);
    p.comments.decorate();
    const quote = article.querySelector('.mp-comment-quote');
    assert.equal(quote.tagName, 'BUTTON');
    assert.equal(quote.type, 'button');
    // Enter or Space on a button is a click.
    fire('click', { target: quote });
    assert.equal(p.comments.highlighted(), 'black cat');
    // Craft's own buttons in a comment (its actions menu) do not show the text.
    fire('click', { target: document.body });
    const own = el('button');
    article.append(own);
    fire('click', { target: own });
    assert.equal(p.comments.highlighted(), null);
    p.comments.destroy();
});

test('a marker shows each anchored comment; a click opens the comment, and Escape closes it', async () => {
    const anchor = { commentId: 7, fieldPath: 'fields.body', quote: 'black cat', prefix: 'The ', suffix: ' sleeps.', author: 'Ann Lee', html: '<p>Needs a source.</p>' };
    const p = await page({ stored: { 1: [anchor] } });
    rects = [{ left: 100, right: 160, top: 40, width: 60, height: 18 }];
    p.render();
    assert.deepEqual(p.comments.markers(), [{ commentId: 7, label: 'Comment by Ann Lee' }]);
    const marker = document.querySelector('.mp-comment-marker');
    assert.equal(marker.tagName, 'BUTTON');
    assert.equal(marker.title, 'Comment by Ann Lee');
    marker.click();
    const pop = document.querySelector('.mp-comment-pop');
    assert.equal(pop.getAttribute('role'), 'dialog');
    assert.equal(pop.getAttribute('aria-label'), 'Comment by Ann Lee');
    assert.equal(pop.querySelector('.mp-comment-pop__author').textContent, 'Ann Lee');
    assert.equal(pop.querySelector('.mp-comment-pop__body').innerHTML, '<p>Needs a source.</p>');
    assert.equal(document.activeElement, pop);
    assert.equal(p.comments.highlighted(), 'black cat');
    // The comment was edited: the open popover shows the new text.
    anchor.html = '<p>Has a source.</p>';
    p.serverSays({ elementId: 1 });
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.equal(pop.querySelector('.mp-comment-pop__body').innerHTML, '<p>Has a source.</p>');
    pop.fire('keydown', { key: 'Escape' });
    assert.equal(document.querySelector('.mp-comment-pop'), null);
    assert.equal(document.activeElement, marker, 'the focus goes back to the marker');
    p.comments.destroy();
    assert.equal(document.querySelector('.mp-comment-marker'), null);
});

test('the comment box closes with "Cancel" and Escape, and tells when the comment was not saved', async () => {
    const p = await page({ answer: (call) => (call.path === 'multiplayer/comments' ? Promise.resolve({ ok: false, status: 500 }) : null) });
    send(p);
    await settle();
    assert.equal(box().querySelector('.mp-comment-box__error').textContent, 'The comment was not saved. Try again.');
    assert.equal(box().querySelector('.submit').disabled, false, 'the user can send again');
    box().fire('keydown', { key: 'Escape' });
    assert.equal(box(), null);
    p.shortcut();
    box().querySelector('.btn').click();
    assert.equal(box(), null);
    p.comments.destroy();
});

test('a field that becomes hidden in the session loses its anchors: the marker, the open comment and the quote go', async () => {
    const anchor = { commentId: 7, fieldPath: 'fields.body', quote: 'black cat', prefix: 'The ', suffix: ' sleeps.', author: 'Ann', html: '<p>Secret</p>' };
    const p = await page({ stored: { 1: [anchor] } });
    const article = p.article(7);
    rects = [{ left: 100, right: 160, top: 120, width: 60, height: 18 }];
    p.comments.decorate();
    p.render();
    assert.deepEqual(p.comments.markers().map((marker) => marker.commentId), [7]);
    assert.equal(quoteOf(article), 'On “black cat”');
    document.querySelector('.mp-comment-marker').click();
    assert.notEqual(document.querySelector('.mp-comment-pop'), null);

    // The members event of another room, and a field that is not the comment's, change nothing.
    p.hideField('fields.body', 'other');
    p.session.protects = (key) => (key === 'fields.summary' ? 'hidden' : null);
    fire('multiplayer:members', { detail: { room: 'r', members: [] } });
    assert.equal(quoteOf(article), 'On “black cat”');

    p.session.protects = (key) => (key === 'fields.body' ? 'hidden' : null);
    fire('multiplayer:members', { detail: { room: 'r', members: [] } });
    p.render();
    assert.equal(quoteOf(article), null, 'the quote is content of the hidden field');
    assert.equal(document.querySelector('.mp-comment-pop'), null);
    assert.deepEqual(p.comments.markers(), []);
    assert.equal(await p.comments.show(7), 'missing');
    p.comments.destroy();
});

test('many comments whose text changed: the searches of one moment have a limit, and the others follow', async () => {
    mock.timers.enable({ apis: ['Date'] });
    try {
        // Each search compares a quote of 1000 characters with the text between its context: a million steps.
        const quote = 'q'.repeat(1000);
        const stored = Array.from({ length: 6 }, (_, i) => ({ commentId: i + 1, fieldPath: 'fields.body', quote, prefix: 'the prefix of it:', suffix: ':the suffix of it' }));
        const p = await page({ text: `the prefix of it:${'q'.repeat(600)}${'r'.repeat(400)}:the suffix of it`, stored: { 1: stored } });
        let again = 0;
        p.session.awareness.scheduleRender = () => again++;
        rects = [{ left: 100, right: 160, top: 40, width: 60, height: 18 }];
        p.render();
        assert.deepEqual(p.comments.markers().map((marker) => marker.commentId), [1, 2, 3, 4], 'four million steps, then the others wait');
        assert.ok(again > 0, 'the page draws again for the others');
        // A comment that waits is not orphaned.
        const article = p.article(6);
        p.comments.decorate();
        assert.equal(quoteOf(article).startsWith('On “'), true);
        mock.timers.tick(100);
        p.render();
        assert.deepEqual(p.comments.markers().map((marker) => marker.commentId), [1, 2, 3, 4, 5, 6]);
        p.comments.destroy();
    } finally {
        mock.timers.reset();
    }
});
