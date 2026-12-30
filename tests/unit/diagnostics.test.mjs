// Unit test of the "Test connection" button (resources/js/diagnostics.js) on a small fake DOM:
// the request, a row for each result with its status and fix, and an error.
import assert from 'node:assert/strict';
import { test } from 'node:test';

class Element {
    constructor(tag) {
        this.tagName = tag.toUpperCase();
        this.children = [];
        this.dataset = {};
        this.style = {};
        this.className = '';
        this.textContent = '';
        this.disabled = false;
    }
    append(...nodes) {
        this.children.push(...nodes);
    }
    replaceChildren(...nodes) {
        this.children = nodes;
    }
    querySelector(selector) {
        for (const child of this.children) {
            if (selector === 'button' ? child.tagName === 'BUTTON' : 'multiplayerResults' in child.dataset) return child;
            const found = child.querySelector(selector);
            if (found) return found;
        }
        return null;
    }
}

globalThis.window = {};
globalThis.document = { createElement: (tag) => new Element(tag) };
globalThis.location = { href: 'https://site.test/admin/settings/plugins/multiplayer' };
globalThis.history = { state: { page: { props: { craft: { actionUrl: 'https://site.test/admin/actions', csrfTokenValue: 'token' } } } } };

const { runDiagnostics } = await import('../../resources/js/diagnostics.js');

/** The settings box: a button and the results box. */
function settingsBox() {
    const container = new Element('div');
    const button = new Element('button');
    const results = new Element('div');
    results.dataset.multiplayerResults = '';
    container.append(button, results);
    return { container, button, results };
}

test('posts to the diagnostics action and shows each result with its status and fix', async () => {
    const requests = [];
    globalThis.fetch = async (url, init) => {
        requests.push({ url, init });
        return {
            ok: true,
            json: async () => ({
                results: [
                    { name: 'transport', status: 'pass', message: 'The HTTP relay.', fix: '' },
                    { name: 'cache', status: 'fail', message: 'No locks.', fix: 'Use Redis.' },
                ],
            }),
        };
    };
    const { container, button, results } = settingsBox();

    await runDiagnostics(container);

    assert.equal(requests[0].url, 'https://site.test/admin/actions/multiplayer/diagnostics');
    assert.equal(requests[0].init.method, 'POST');
    assert.equal(requests[0].init.headers['X-CSRF-TOKEN'], 'token');
    const rows = results.children[0].children;
    assert.deepEqual(rows.map((row) => [row.dataset.check, row.dataset.status]), [['transport', 'pass'], ['cache', 'fail']]);
    assert.equal(rows[0].children.length, 2, 'a pass has no fix line');
    assert.equal(rows[1].children[2].textContent, 'Fix: Use Redis.');
    assert.equal(button.disabled, false);
});

test('shows an error when the request fails', async () => {
    globalThis.fetch = async () => ({ ok: false, status: 403 });
    const { container, results } = settingsBox();

    await runDiagnostics(container);

    assert.equal(results.children[0].textContent, 'The checks did not run: HTTP 403');
});
