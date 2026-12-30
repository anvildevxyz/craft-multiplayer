// The entry index presence: the avatars of the users who edit an entry now, in the entry's row
// of the entry index. A click on an avatar opens the room's edit page (the entry, or the shared draft).
//
// The loader (loader.js) loads this script (cp-index.js) on entry index pages. The page sends one
// request with the IDs of all its rows (`multiplayer/rooms/index`): when the page opens, when its rows
// change (a search, a sort, the next page), and every REFRESH ms while the tab shows. The server reads
// the rooms from its RoomRegistry cache, and sends only rooms of entries that the user may view.

import { colorOf, initials } from './avatars.js';
import { postJson } from './channels.js';
import { t } from './i18n.js';
import { inertiaPage, isEntryIndex, sameOriginUrl } from './page.js';

/** The page asks again this often while the tab shows. */
const REFRESH = 30000;
/** The rows change in bursts (Vue draws a page in parts): wait this long for them to settle. */
const SETTLE = 300;
/** The avatars that a row shows; the others are a "+N" mark. */
export const SHOWN = 3;
/** The most rows of one request (IndexPresence::MAX_IDS): a longer page shows avatars on its first rows. */
export const MAX_IDS = 500;

const STYLE = `
.mp-index { display: inline-flex; align-items: center; margin-inline-start: 8px; vertical-align: middle; }
.mp-index__avatar { width: 22px; height: 22px; margin-left: -5px; border: 2px solid #fff; border-radius: 50%;
  display: grid; place-items: center; color: #fff; font: 600 9px/1 system-ui, sans-serif; text-decoration: none; }
.mp-index__avatar:first-child { margin-left: 0; }
a.mp-index__avatar:hover { box-shadow: 0 0 0 2px #1f2937; }
a.mp-index__avatar:focus-visible { outline: 2px solid #2563eb; outline-offset: 1px; }
.mp-index__more { margin-left: 4px; color: #4b5563; font: 500 11px/1 system-ui, sans-serif; }
`;

/** The index rows on the page: elements with Craft's `data-index-id`, but not the cards of a nested element field. */
const indexRows = (root) => [...root.querySelectorAll('[data-index-id]')].filter((row) => !('nestedId' in row.dataset));

/** The IDs of the index rows, sorted, without repeats. */
export const rowIds = (root) =>
    [...new Set(indexRows(root).map((row) => Number(row.dataset.indexId)))].filter((id) => Number.isInteger(id) && id > 0).sort((a, b) => a - b);

/** The place in a row for the avatars: in a table, the cell with the title; else the row itself. */
function slotOf(row) {
    if (row.tagName !== 'TR') return row;
    const cells = [...row.children].filter((cell) => cell.tagName === 'TD' && !cell.classList.contains('cp-table-cell--select'));
    return cells.find((cell) => cell.querySelector('craft-chip, a[href]')) ?? cells[0] ?? row;
}

/** Gives an element its accessible name, and the same text as its tooltip. */
function labelled(el, label) {
    el.title = label;
    el.setAttribute('aria-label', label);
}

/** The avatars of one row: a link for each user, and "+N" for the users after the first SHOWN. */
function avatarGroup(doc, users, key) {
    const group = doc.createElement('span');
    group.className = 'mp-index';
    group.dataset.mpIndex = key;
    for (const user of users.slice(0, SHOWN)) {
        // The server sends edit page URLs, but a page must open only links of the control panel.
        const url = sameOriginUrl(user.url);
        const avatar = doc.createElement(url ? 'a' : 'span');
        avatar.className = 'mp-index__avatar';
        avatar.style.background = colorOf(user.id);
        avatar.textContent = initials(user.name);
        labelled(avatar, t('{name} edits this entry', { name: user.name }));
        if (url) avatar.href = url;
        else avatar.setAttribute('role', 'img');
        group.append(avatar);
    }
    const more = users.slice(SHOWN);
    if (more.length) {
        const mark = doc.createElement('span');
        mark.className = 'mp-index__more';
        mark.textContent = `+${more.length}`;
        labelled(mark, t('{names} also edit this entry', { names: more.map((user) => user.name).join(', ') }));
        mark.setAttribute('role', 'img');
        group.append(mark);
    }
    // The row selects or opens its entry on a click, a key or a drag: an avatar only opens its link.
    for (const type of ['click', 'dblclick', 'keydown', 'pointerdown', 'mousedown']) {
        group.addEventListener(type, (event) => event.stopPropagation());
    }
    return group;
}

/** Draws the avatars of the rows from the server's answer (entry ID → users). A row that did not change stays. */
export function draw(root, entries) {
    for (const row of indexRows(root)) {
        const users = entries[row.dataset.indexId] ?? [];
        const key = JSON.stringify(users);
        const old = row.querySelector('[data-mp-index]');
        if (old && old.dataset.mpIndex === key) continue;
        old?.remove();
        if (users.length) slotOf(row).append(avatarGroup(root.ownerDocument ?? root, users, key));
    }
}

/**
 * Shows the avatars on the entry index page while it is open. Returns stop(), which removes them.
 * `craft`: the page's Craft data (actionUrl, csrfTokenValue).
 */
export function indexPresence(craft, { doc = document, refresh = REFRESH } = {}) {
    let entries = {};
    let ids = '';
    let request = 0;
    let stopped = false;
    let settle = null;
    let timer = null;
    // The round came while the tab was hidden: ask when it shows again.
    let due = false;

    const style = doc.createElement('style');
    style.textContent = STYLE;
    doc.head.append(style);

    async function ask() {
        // The next round comes `refresh` ms after the last request, whatever started it.
        clearTimeout(timer);
        timer = setTimeout(() => (doc.hidden ? (due = true) : ask()), refresh);
        due = false;
        const all = rowIds(doc);
        ids = all.join(',');
        const list = all.slice(0, MAX_IDS);
        const mine = ++request;
        if (!list.length) {
            entries = {};
            return;
        }
        let answer = null;
        try {
            const response = await postJson(craft, 'multiplayer/rooms/index', { ids: list });
            // 401, 403: the user may not co-edit; 404: an old plugin; 422: the server refuses the IDs.
            // Ask no more on this page.
            if ([401, 403, 404, 422].includes(response.status)) return stop();
            // 429, 5xx: the next round asks again.
            if (response.ok) answer = await response.json();
        } catch {
            return; // offline: the next round asks again
        }
        if (stopped || mine !== request || !answer) return;
        if (answer.enabled === false) return stop();
        entries = answer.entries ?? {};
        draw(doc, entries);
    }

    // A new page of rows asks at once. Rows that Vue drew again get their avatars again. The avatars'
    // own changes need nothing.
    const own = (node) => node.dataset?.mpIndex !== undefined;
    const observer = new MutationObserver((records = []) => {
        if (records.length && records.every((r) => [...r.addedNodes, ...r.removedNodes].every(own))) return;
        clearTimeout(settle);
        settle = setTimeout(() => {
            if (stopped) return;
            if (rowIds(doc).join(',') !== ids) ask();
            else draw(doc, entries);
        }, SETTLE);
    });
    observer.observe(doc.body, { childList: true, subtree: true });

    const shown = () => {
        if (due && !doc.hidden) ask();
    };
    doc.addEventListener('visibilitychange', shown);

    function stop() {
        if (stopped) return;
        stopped = true;
        observer.disconnect();
        clearTimeout(settle);
        clearTimeout(timer);
        doc.removeEventListener('visibilitychange', shown);
        style.remove();
        for (const group of doc.querySelectorAll('[data-mp-index]')) group.remove();
    }

    ask();
    return stop;
}

/** Starts the avatars on an entry index page, and stops them when an Inertia visit leaves it. */
export function watchEntryIndex() {
    let stop = null;
    const check = () => {
        const page = inertiaPage();
        const on = isEntryIndex(page);
        if (on === Boolean(stop)) return;
        if (on) stop = indexPresence(page.props?.craft ?? {});
        else {
            stop();
            stop = null;
        }
    };
    check();
    document.addEventListener('inertia:navigate', check);
    window.addEventListener('popstate', check);
}
