// The script that Craft prints on every control panel page. It is small: it loads the main script
// (cp-main.js, about 250 KB) only when the page is an element edit page that could have a room, also
// after an Inertia visit from another page. The main script then decides if the page has a room. On an
// entry index page, it loads the script of the entry index presence (cp-index.js).
//
// Other plugins: window.CraftMultiplayer and the `multiplayer:ready` event exist only after the main
// script ran, so only on edit pages. Listen for the event: it can come after an Inertia visit.

import { editPageProps, inertiaPage, isEntryIndex, loadSibling } from './page.js';

const MAIN = 'cp-main.js';
const INDEX = 'cp-index.js';
// The URL of this script, with Craft's version query: the main script is published next to it.
const self = document.currentScript?.src ?? '';
const loaded = new Set();

/** Loads a script the first time that a page needs it. After a failed load, the next page tries again. */
function loadOnce(name) {
    if (loaded.has(name)) return;
    loaded.add(name);
    loadSibling(self, name).catch(() => loaded.delete(name)); // the browser logs the failed request
}

function check() {
    if (!self) return;
    const page = inertiaPage();
    // The index script then follows the Inertia visits itself (watchEntryIndex()).
    if (isEntryIndex(page)) loadOnce(INDEX);
    if (editPageProps(page)) loadOnce(MAIN);
}

// The "Test connection" button of the plugin settings (Multiplayer::diagnosticsButton()): its script
// (cp-diagnostics.js, diagnostics.js) loads at the first click.
let diagnostics = null;
document.addEventListener('click', (event) => {
    const box = event.target?.closest?.('[data-multiplayer-diagnostics]');
    if (!box || !self || !event.target.closest('craft-button, button')) return;
    diagnostics ??= loadSibling(self, 'cp-diagnostics.js');
    diagnostics
        .then(() => window.CraftMultiplayerDiagnostics.run(box))
        .catch(() => {
            // The script did not load (an old publish, a 404, a CSP): say so, and load again at the next click.
            diagnostics = null;
            const results = box.querySelector('[data-multiplayer-results]');
            if (results) results.textContent = results.dataset.loadError ?? '';
        });
});

check();
document.addEventListener('inertia:navigate', check);
window.addEventListener('popstate', check);

// The forms of the moderator actions in the Live sessions utility ask first.
document.addEventListener('submit', (event) => {
    const text = event.target.closest?.('form[data-mp-confirm]')?.dataset.mpConfirm;
    if (text && !window.confirm(text)) event.preventDefault();
});
