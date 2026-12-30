// Unit test of the loader (resources/js/loader.js) and the "Test connection" button: the button's
// script loads at the first click only, and a script that does not load shows the text of the page. The
// forms of the Live sessions utility ask for a confirmation.
import assert from 'node:assert/strict';
import { test } from 'node:test';

const scripts = [];
const listeners = {};
let fail = false;

globalThis.window = { addEventListener() {} };
globalThis.history = { state: null };
globalThis.location = { href: 'https://site.test/admin/settings/plugins/multiplayer' };
globalThis.document = {
    currentScript: { src: 'https://site.test/cpresources/abc/cp.js?v=1' },
    head: {
        append(script) {
            scripts.push(script.src);
            queueMicrotask(() => (fail ? script.onerror(new Error('404')) : script.onload()));
        },
    },
    createElement: () => ({}),
    addEventListener: (type, listener) => (listeners[type] = listener),
};

await import('../../resources/js/loader.js');

/** The settings box with its button and results box, and a click on the button. */
function click() {
    const results = { dataset: { loadError: 'The script did not load.' }, textContent: '' };
    const box = { querySelector: () => results };
    const button = { closest: (selector) => (selector === 'button' ? button : box) };
    listeners.click({ target: button });
    return { box, results };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test('loads no script on a page that is not an edit page', () => {
    assert.deepEqual(scripts, []);
});

test('shows the text of the page when the script of the checks does not load, and loads it again at the next click', async () => {
    fail = true;
    const { results } = click();
    await settle();

    assert.deepEqual(scripts, ['https://site.test/cpresources/abc/cp-diagnostics.js?v=1']);
    assert.equal(results.textContent, 'The script did not load.');

    fail = false;
    const runs = [];
    window.CraftMultiplayerDiagnostics = { run: (box) => runs.push(box) };
    const second = click();
    await settle();
    const third = click();
    await settle();

    assert.equal(scripts.length, 2, 'the script loads once after it loaded');
    assert.deepEqual(runs, [second.box, third.box]);
});

test('loads the script of the entry index presence on an entry index page, once', async () => {
    const before = scripts.length;
    history.state = { page: { component: 'content/Index', props: {} } };
    listeners['inertia:navigate']();
    listeners['inertia:navigate']();
    await settle();

    assert.deepEqual(scripts.slice(before), ['https://site.test/cpresources/abc/cp-index.js?v=1']);
    history.state = null;
});

test('a main script that did not load is loaded again at the next edit page', async () => {
    const before = scripts.length;
    history.state = { page: { component: 'entries/Edit', props: { elementType: 'entry', canonicalId: 5 } } };
    fail = true;
    listeners['inertia:navigate']();
    await settle();
    assert.deepEqual(scripts.slice(before), ['https://site.test/cpresources/abc/cp-main.js?v=1']);

    fail = false;
    listeners['inertia:navigate']();
    await settle();
    listeners['inertia:navigate']();
    await settle();
    assert.equal(scripts.length - before, 2, 'one more load after the failed one, then none');
    history.state = null;
});

test('asks before a form of a moderator action posts, and stops it when the user says no', () => {
    const asked = [];
    let answer = false;
    window.confirm = (text) => (asked.push(text), answer);
    const submit = (form) => {
        const event = { target: { closest: (selector) => (selector === 'form[data-mp-confirm]' ? form : null) }, stopped: false, preventDefault() { this.stopped = true; } };
        listeners.submit(event);
        return event.stopped;
    };
    const form = { dataset: { mpConfirm: 'End the live session?' } };

    assert.equal(submit(form), true, 'no: the form does not post');
    answer = true;
    assert.equal(submit(form), false, 'yes: the form posts');
    assert.equal(submit(null), false, 'another form posts without a question');
    assert.deepEqual(asked, ['End the live session?', 'End the live session?']);
});
