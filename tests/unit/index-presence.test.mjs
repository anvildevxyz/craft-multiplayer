// Unit test of the entry index presence (resources/js/index-presence.js) on a small fake DOM: the
// row IDs of the page, the avatars in the title cell with their accessible names and links, one request
// for the page, and the stop when the user may not co-edit.
import assert from 'node:assert/strict';
import { test } from 'node:test';

/** A fake element: children, dataset, attributes, and the few selectors that the script uses. */
class Element {
    constructor(tag) {
        this.tagName = tag.toUpperCase();
        this.children = [];
        this.parent = null;
        this.dataset = {};
        this.attributes = {};
        this.style = {};
        this.listeners = {};
        this.className = '';
        this.textContent = '';
        this.title = '';
    }
    get classList() {
        return { contains: (name) => this.className.split(/\s+/).includes(name) };
    }
    setAttribute(name, value) {
        this.attributes[name] = String(value);
    }
    getAttribute(name) {
        return this.attributes[name] ?? null;
    }
    append(...nodes) {
        for (const node of nodes) {
            node.remove();
            node.parent = this;
            this.children.push(node);
        }
    }
    remove() {
        if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
        this.parent = null;
    }
    addEventListener(type, fn) {
        (this.listeners[type] ??= []).push(fn);
    }
    removeEventListener(type, fn) {
        this.listeners[type] = (this.listeners[type] ?? []).filter((f) => f !== fn);
    }
    /** `[data-x]`, `tag` and `tag[attr]`, in a list with commas. */
    matches(selectors) {
        return selectors.split(',').some((selector) => {
            const [, tag, attr] = selector.trim().match(/^([\w-]*)(?:\[([\w-]+)\])?$/) ?? [];
            if (tag && tag.toUpperCase() !== this.tagName) return false;
            if (!attr) return Boolean(tag);
            if (attr.startsWith('data-')) return attr.slice(5).replace(/-(\w)/g, (m, c) => c.toUpperCase()) in this.dataset;
            return attr in this || attr in this.attributes;
        });
    }
    querySelectorAll(selectors) {
        const found = [];
        const walk = (node) => {
            for (const child of node.children) {
                if (child.matches(selectors)) found.push(child);
                walk(child);
            }
        };
        walk(this);
        return found;
    }
    querySelector(selectors) {
        return this.querySelectorAll(selectors)[0] ?? null;
    }
}

const doc = new Element('#document');
doc.head = new Element('head');
doc.body = new Element('body');
doc.append(doc.head, doc.body);
doc.hidden = false;
doc.createElement = (tag) => {
    const el = new Element(tag);
    el.ownerDocument = doc;
    return el;
};
doc.body.ownerDocument = doc;

let observed = null;
globalThis.MutationObserver = class {
    constructor(fn) {
        observed = fn;
    }
    observe() {}
    disconnect() {
        observed = null;
    }
};
globalThis.location = { href: 'https://site.test/admin/content/entries', origin: 'https://site.test' };
globalThis.history = { state: null };
globalThis.window = { Craft: { translations: {} } };

const { draw, indexPresence, MAX_IDS, rowIds, SHOWN } = await import('../../resources/js/index-presence.js');
const { isEntryIndex } = await import('../../resources/js/page.js');

/** A table row of the index: the select cell, the title cell with a chip, and a status cell. */
function tableRow(id, attrs = {}) {
    const row = doc.createElement('tr');
    Object.assign(row.dataset, { indexId: String(id) }, attrs);
    const select = doc.createElement('td');
    select.className = 'cp-table-cell cp-table-cell--select';
    const title = doc.createElement('td');
    title.className = 'cp-table-cell';
    title.append(doc.createElement('craft-chip'));
    const status = doc.createElement('td');
    row.append(select, title, status);
    return row;
}

function page(...rows) {
    doc.body.children = [];
    const table = doc.createElement('table');
    table.append(...rows);
    doc.body.append(table);
    return rows;
}

const user = (id, name) => ({ id, name, url: `https://site.test/admin/content/entries/news/${id}` });

test('an entry index is Craft\'s content/Index page', () => {
    assert.equal(isEntryIndex({ component: 'content/Index' }), true);
    assert.equal(isEntryIndex({ component: 'elements/Index' }), false);
    assert.equal(isEntryIndex(null), false);
});

test('reads the IDs of the rows once each, sorted, without the cards of a nested element field', () => {
    page(tableRow(12), tableRow(3), tableRow(12), tableRow(7, { nestedId: '7' }), tableRow('x'));
    assert.deepEqual(rowIds(doc), [3, 12]);
});

test('draws the avatars in the title cell, with an accessible name and the link of the room', () => {
    const [row, other] = page(tableRow(5), tableRow(6));
    draw(doc, { 5: [user(2, 'Anna Muster'), user(3, 'Bob')] });

    const group = row.children[1].querySelector('[data-mp-index]');
    assert.ok(group, 'the title cell has the avatars');
    assert.equal(row.children[0].querySelector('[data-mp-index]'), null, 'not the select cell');
    assert.equal(other.querySelector('[data-mp-index]'), null, 'a row without users has no avatars');
    const [anna, bob] = group.children;
    assert.equal(anna.tagName, 'A');
    assert.equal(anna.href, 'https://site.test/admin/content/entries/news/2');
    assert.equal(anna.getAttribute('aria-label'), 'Anna Muster edits this entry');
    assert.equal(anna.title, 'Anna Muster edits this entry');
    assert.equal(anna.textContent, 'AM');
    assert.match(anna.style.background, /^#/);
    assert.equal(bob.getAttribute('aria-label'), 'Bob edits this entry');
});

test(`shows ${SHOWN} avatars and a "+N" mark with the names of the others`, () => {
    const [row] = page(tableRow(5));
    draw(doc, { 5: [user(1, 'A'), user(2, 'B'), user(3, 'C'), user(4, 'D'), user(5, 'E')] });

    const group = row.querySelector('[data-mp-index]');
    assert.equal(group.children.length, SHOWN + 1);
    const more = group.children.at(-1);
    assert.equal(more.textContent, '+2');
    assert.equal(more.getAttribute('role'), 'img');
    assert.equal(more.getAttribute('aria-label'), 'D, E also edit this entry');
});

test('keeps the avatars of a row that did not change, and removes them when the users leave', () => {
    const [row] = page(tableRow(5));
    draw(doc, { 5: [user(2, 'Anna')] });
    const group = row.querySelector('[data-mp-index]');
    draw(doc, { 5: [user(2, 'Anna')] });
    assert.equal(row.querySelector('[data-mp-index]'), group);

    draw(doc, {});
    assert.equal(row.querySelector('[data-mp-index]'), null);
});

test('a link that is not on the control panel\'s origin is no link', () => {
    for (const url of ['javascript:alert(1)', 'https://other.test/admin']) {
        const [row] = page(tableRow(5));
        draw(doc, { 5: [{ id: 2, name: 'Anna', url }] });

        const avatar = row.querySelector('[data-mp-index]').children[0];
        assert.equal(avatar.tagName, 'SPAN', url);
        assert.equal(avatar.href, undefined);
        assert.equal(avatar.getAttribute('role'), 'img');
    }
});

test('a click on an avatar does not reach the row (it would select or open the row)', () => {
    const [row] = page(tableRow(5));
    draw(doc, { 5: [user(2, 'Anna')] });
    let stopped = 0;
    for (const type of ['click', 'keydown', 'pointerdown']) {
        for (const fn of row.querySelector('[data-mp-index]').listeners[type]) fn({ stopPropagation: () => stopped++ });
    }
    assert.equal(stopped, 3);
});

const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const craft = { actionUrl: 'https://site.test/admin/actions', csrfTokenValue: 'token' };

test('sends one request with the IDs of all rows, draws the answer, and asks again for a new page of rows', async () => {
    const [, row] = page(tableRow(9), tableRow(4));
    const requests = [];
    globalThis.fetch = async (url, init) => {
        requests.push({ url, body: JSON.parse(init.body), token: init.headers['X-CSRF-TOKEN'] });
        return { ok: true, status: 200, json: async () => ({ enabled: true, entries: { 4: [user(2, 'Anna')] } }) };
    };

    const stop = indexPresence(craft, { doc });
    await settle();
    assert.deepEqual(requests, [{ url: 'https://site.test/admin/actions/multiplayer/rooms/index', body: { ids: [4, 9] }, token: 'token' }]);
    assert.ok(row.querySelector('[data-mp-index]'));

    // Vue draws the next page: one request for its rows.
    page(tableRow(20), tableRow(21));
    observed();
    await settle(350);
    assert.deepEqual(requests.at(-1).body, { ids: [20, 21] });
    assert.equal(requests.length, 2);

    stop();
    assert.equal(doc.querySelectorAll('[data-mp-index]').length, 0);
    assert.equal(doc.head.querySelectorAll('style').length, 0, 'the style goes too');
});

test('asks no more when the server says no (403) or that co-editing is off', async () => {
    for (const answer of [{ ok: false, status: 403 }, { ok: true, status: 200, json: async () => ({ enabled: false }) }]) {
        page(tableRow(4));
        let requests = 0;
        globalThis.fetch = async () => {
            requests++;
            return answer;
        };
        indexPresence(craft, { doc, refresh: 20 });
        await settle(80);
        assert.equal(requests, 1);
        assert.equal(observed, null, 'the page stops watching its rows');
    }
});

test('asks again on the next round after a failed request (429)', async () => {
    page(tableRow(4));
    let requests = 0;
    globalThis.fetch = async () => {
        requests++;
        return { ok: false, status: 429 };
    };
    const stop = indexPresence(craft, { doc, refresh: 20 });
    await settle(70);
    stop();
    assert.ok(requests >= 2, `${requests} requests`);
});

test(`sends at most ${MAX_IDS} IDs: a longer page shows the avatars of its first rows`, async () => {
    page(...Array.from({ length: MAX_IDS + 2 }, (_, i) => tableRow(i + 1)));
    const bodies = [];
    globalThis.fetch = async (url, init) => {
        bodies.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => ({ enabled: true, entries: {} }) };
    };
    const stop = indexPresence(craft, { doc });
    await settle();
    stop();
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0].ids.length, MAX_IDS);
});
