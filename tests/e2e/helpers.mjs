// Shared parts of the end-to-end suites: the checks, the login, and the wait for the room.
import { execSync } from 'node:child_process';

// The site URL. The suites check it with required('CRAFT_URL'): tests/run.sh sets it.
export const BASE = process.env.CRAFT_URL;
const PASSWORD = process.env.CRAFT_PASSWORD;

if (!PASSWORD) {
    console.error('Set CRAFT_PASSWORD.');
    process.exit(2);
}

/**
 * The values of env variables that a suite needs, as an object by name. When one is missing or empty,
 * the suite stops with exit code 2 and a message that names it.
 */
export function required(...names) {
    const missing = names.filter((name) => !process.env[name]);
    if (missing.length) {
        console.error(`Set ${missing.join(', ')}.`);
        process.exit(2);
    }
    return Object.fromEntries(names.map((name) => [name, process.env[name]]));
}

let failed = 0;
export function check(ok, label) {
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
}

export function finish() {
    console.log(failed ? `${failed} checks failed.` : 'All checks passed.');
    process.exit(failed ? 1 : 0);
}

/** Logs the page's errors, and dismisses its dialogs. */
function watch(page, name) {
    page.on('pageerror', (e) => console.log(`  [${name} pageerror] ${process.env.DEBUG ? e.stack : e.message}`));
    page.on('dialog', (d) => d.dismiss());
    return page;
}

/** Logs a user in, in a context of their own, and opens a path. */
export async function login(browser, user, path, base = BASE) {
    const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1400, height: 1100 } });
    const page = watch(await context.newPage(), user);
    await signIn(page, user, base);
    if (path) await page.goto(`${base}${path}`);
    return page;
}

/**
 * Fills in Craft's login form, and waits until the page leaves it. Craft allows 10 logins a minute from
 * one IP address (security.defaultRateLimit), for all users together, and answers HTTP 429 after that:
 * `tests/run.sh all` logs in often. Then it waits as long as the answer's Retry-After header says, and
 * tries again.
 */
export async function signIn(page, user, base = BASE) {
    await page.goto(`${base}/admin/login`);
    await page.getByLabel('Username or Email').fill(user);
    await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
    for (let attempt = 1; ; attempt++) {
        const answer = page.waitForResponse((r) => r.request().method() === 'POST' && /\/login$/.test(new URL(r.url()).pathname), { timeout: 15000 }).catch(() => null);
        await page.getByRole('button', { name: 'Sign in' }).click();
        const response = await answer;
        if (response?.status() !== 429 || attempt === 3) break;
        const seconds = Number(response.headers()['retry-after']) || 60;
        console.log(`  [${user}] the login got HTTP 429: next try in ${seconds} s`);
        // The time that the server gives: a wait for its rate limit, not for the plugin.
        await page.waitForTimeout(seconds * 1000 + 500);
    }
    await page.waitForURL((url) => !url.pathname.endsWith('/login'), { timeout: 15000 });
}

/** Waits until the page's room is ready, and returns false after the timeout. */
export const ready = (page, timeout = 20000) =>
    page
        .waitForFunction(() => window.CraftMultiplayer?.status()?.ready, null, { timeout })
        .then(() => true)
        .catch(() => false);

/** The value of the text input or textarea of a form path, such as ['title']. */
export const inputOf = (page, path) => page.locator(`[data-ui-control-path='${JSON.stringify(path)}'] :is(input:not([type=hidden]), textarea)`).first();

/** Waits until a function of the page returns true, and returns false after the timeout. */
export const until = (page, fn, arg, timeout = 8000) =>
    page
        .waitForFunction(fn, arg, { timeout, polling: 100 })
        .then(() => true)
        .catch(() => false);

/** The text of the presence bar. */
export const barText = (page) => page.evaluate(() => document.querySelector('.mp-bar__label')?.textContent ?? null);

/** The time when the suite started: DEBUG output shows the milliseconds since then. */
export const t0 = Date.now();

/**
 * Logs a user in and opens a path. DEBUG=1 also prints the page's multiplayer log, its server frames
 * and its navigations, with milliseconds since the suite started. before(page) runs after the login and
 * before the path opens: for network faults (lossyNetwork, stayOnChannel) that must be there first.
 */
export async function open(browser, user, name, path, before = null) {
    const page = await login(browser, user);
    if (before) await before(page);
    return visit(page, name, path);
}

/** Opens a path in a new tab of a page's browser context: the same user, without a new login (see signIn). */
export async function openTab(page, name, path) {
    const tab = watch(await page.context().newPage(), name);
    return visit(tab, name, path, new URL(page.url()).origin);
}

/**
 * Opens a path on a page that is logged in, with the DEBUG output of open(). A new tab has no origin yet
 * (about:blank): it shares the localStorage of the other tabs of its context.
 */
async function visit(page, name, path, origin = new URL(page.url()).origin) {
    if (process.env.DEBUG) {
        const since = () => String(Date.now() - t0).padStart(6);
        if (page.url() !== 'about:blank') await page.evaluate(() => localStorage.setItem('multiplayer:debug', '1'));
        page.on('console', (m) => /multiplayer/.test(m.text()) && console.log(`  ${since()} [${name}] ${m.text().slice(0, 220)}`));
        page.on('websocket', (ws) => ws.on('framereceived', (f) => /multiplayer\.server|member_removed|member_added|subscription_succeeded/.test(String(f.payload)) && console.log(`  ${since()} [${name}] ws ${String(f.payload).slice(0, 160)}`)));
        page.on('framenavigated', (f) => f === page.mainFrame() && console.log(`  ${since()} [${name}] navigated ${f.url().replace(/^https?:\/\/[^/]+/, '')}`));
    }
    await page.goto(`${origin}${path}`);
    return page;
}

/** The form value of a dropdown option: Craft keeps option values base64-encoded ("base64:bmV3cw==" is "news"). */
const optionValue = (value) => `base64:${btoa(value)}`;

/** Waits until the dropdown of a form path has an option value (optionValue()), and returns false after the timeout. */
export const selectIs = (page, path, value, timeout = 8000) =>
    until(page, ([p, v]) => document.querySelector(`[data-ui-control-path='${JSON.stringify(p)}'] select`)?.value === v, [path, optionValue(value)], timeout);

/** Waits until the text input or textarea of a form path has a value, and returns false after the timeout. */
export const valueIs = (page, path, value, timeout = 8000) =>
    until(page, ([p, v]) => document.querySelector(`[data-ui-control-path='${JSON.stringify(p)}'] :is(input:not([type=hidden]), textarea)`)?.value === v, [path, value], timeout);

/** The text of the notice, or null when no notice shows. */
export const noticeText = (page) => page.evaluate(() => document.querySelector('.mp-notice')?.textContent ?? null);

/** Waits until the notice text matches a regular expression, and returns false after the timeout. */
export const noticeMatches = (page, pattern, timeout = 8000) =>
    until(page, ([source, flags]) => new RegExp(source, flags).test(document.querySelector('.mp-notice')?.textContent ?? ''), [pattern.source, pattern.flags], timeout);

/**
 * Runs fn(editor, arg) in the page with the bound CKEditor of a field. fn goes to the page as source
 * text: it cannot use variables of the suite, only `arg`.
 */
export const withEditor = (page, fn, arg, field = 'fields.richBody') =>
    page.evaluate(
        ({ field, fnSource, arg }) => {
            const entry = [...window.CraftMultiplayer.session.bindings.values()].find((b) => b.field === field);
            return new Function('editor', 'arg', `return (${fnSource})(editor, arg);`)(entry.editor, arg);
        },
        { field, fnSource: fn.toString(), arg },
    );

/** Focuses the editor and selects offsets [start, end] in block `index`, like a user would with the mouse. */
export const select = (page, index, start, end = start, field = 'fields.richBody') =>
    withEditor(
        page,
        (editor, { index, start, end }) => {
            editor.editing.view.focus();
            editor.model.change((writer) => {
                const block = editor.model.document.getRoot().getChild(index);
                writer.setSelection(writer.createRange(writer.createPositionAt(block, start), writer.createPositionAt(block, end)));
            });
        },
        { index, start, end },
        field,
    );

/** The offset of a text in block `index` of the bound CKEditor of a field, or -1. */
export const offsetIn = (page, text, index = 0, field = 'fields.richBody') =>
    withEditor(page, (editor, [t, i]) => [...editor.model.document.getRoot().getChild(i).getChildren()].map((n) => n.data ?? '').join('').indexOf(t), [text, index], field);

/** The page's own "Save" button: not the one of a slideout. */
export const saveButton = (page) =>
    page.locator('craft-button[type=submit]:visible', { hasText: /^\s*Save\s*$/ }).filter({ hasNot: page.locator('xpath=ancestor::*[contains(@class,"slideout-panel")]') }).first();

/** Adds text at the end of the first block of the bound CKEditor of a field. */
export const appendToBody = (page, text, field = 'fields.richBody', at = 'end') =>
    withEditor(page, (editor, [t, offset]) => editor.model.change((w) => w.insertText(t, w.createPositionAt(editor.model.document.getRoot().getChild(0), offset))), [text, at], field);

/** Removes `length` characters at offset `at` of the first block of the bound CKEditor of a field. */
export const removeFromBody = (page, at, length, field = 'fields.richBody') =>
    withEditor(
        page,
        (editor, [from, n]) =>
            editor.model.change((w) => {
                const block = editor.model.document.getRoot().getChild(0);
                w.remove(w.createRange(w.createPositionAt(block, from), w.createPositionAt(block, from + n)));
            }),
        [at, length],
        field,
    );

/** The HTML of the bound CKEditor of a field, or null when the field is not bound. */
export const editorData = (page, field = 'fields.richBody') =>
    page.evaluate((f) => [...window.CraftMultiplayer.session.bindings.values()].find((b) => b.field === f)?.editor.getData() ?? null, field);

/**
 * Runs a fixture command line from tests/run.sh (cmd) and returns its result: the JSON of its one line
 * that starts with "@e2e " (e2eOut() in tests/fixtures/e2e-target.php). PHP warnings around it do not
 * matter. {name} placeholders in the command get the values of `vars`.
 */
export function fixture(command, vars = {}) {
    const line = Object.entries(vars).reduce((c, [k, v]) => c.replaceAll(`{${k}}`, String(v)), command);
    const output = execSync(line, { encoding: 'utf8' });
    const result = output.split('\n').findLast((l) => l.startsWith('@e2e '));
    if (result === undefined) throw new Error(`No fixture result in the output of: ${line}\n${output.slice(-1000)}`);
    return JSON.parse(result.slice(5));
}

// The suites make faults on the network, not in the plugin's code: Playwright routes the page's
// WebSocket (Reverb, Pusher) and the HTTP relay's requests.

const EVENT = 'client-y';
const isRelay = (action) => (url) => decodeURIComponent(url.href).includes(`multiplayer/relay/${action}`);

/** The member message in a WebSocket frame of the Pusher protocol, or null. */
function whisperOf(frame) {
    try {
        const f = JSON.parse(frame);
        if (f.event !== EVENT) return null;
        return typeof f.data === 'string' ? JSON.parse(f.data) : f.data;
    } catch {
        return null;
    }
}

/**
 * Makes the page's WebSocket fail, as a proxy that blocks WebSockets does: each connection closes at
 * once. Call it before the page opens the room.
 */
export async function blockWebSocket(page) {
    await page.routeWebSocket(/./, (ws) => ws.close());
}

/**
 * Makes the page lose incoming member messages, as a bad connection does. Call it before the page
 * opens the room. drop(type, count, part) loses the next `count` messages of `type` (only part `part`
 * of each, if given); stop() loses no more.
 */
export async function lossyNetwork(page) {
    const rules = [];
    const lose = (message) => {
        const rule = rules.find((r) => r.count > 0 && r.type === message?.t && (r.part === null || r.part === message.i));
        if (rule) rule.count--;
        return Boolean(rule);
    };
    await page.routeWebSocket(/./, (ws) => {
        const server = ws.connectToServer();
        server.onMessage((frame) => {
            if (!lose(whisperOf(frame))) ws.send(frame);
        });
    });
    await page.route(isRelay('sync'), async (route) => {
        // A request that is in flight when the suite closes the page has no answer: that is not an error.
        const response = await route.fetch().catch(() => null);
        if (!response) return;
        if (!response.ok()) return route.fulfill({ response });
        const json = await response.json();
        json.messages = json.messages.filter((message) => !lose(message));
        await route.fulfill({ response, json });
    });
    return {
        drop: (type, count = 1, part = null) => rules.push({ type, count, part }),
        stop: () => rules.splice(0),
    };
}

/**
 * Keeps the page's room channel open after the page leaves it, as a changed browser script could do.
 * Call it before the page opens the room. send(message) then sends a member message on that channel:
 * the server stamps it with the page user's ID. It returns what the server answered (HTTP relay) or
 * null (WebSocket: the server does not answer a client event).
 */
export async function stayOnChannel(page) {
    let socket = null;
    let channel = null;
    let relay = null;
    await page.routeWebSocket(/./, (ws) => {
        const server = ws.connectToServer();
        socket = server;
        ws.onMessage((frame) => {
            try {
                const f = JSON.parse(frame);
                if (f.event === 'pusher:subscribe' && String(f.data?.channel).startsWith('presence-')) channel = f.data.channel;
                // The page leaves the channel: the channel stays open.
                if (f.event === 'pusher:unsubscribe') return;
            } catch {}
            server.send(frame);
        });
    });
    await page.route(isRelay('sync'), async (route) => {
        const request = route.request();
        relay = { url: request.url(), headers: request.headers(), body: request.postDataJSON() };
        await route.continue();
    });
    // The relay's leave would end the connection on the server.
    await page.route(isRelay('leave'), (route) => route.fulfill({ status: 200, json: {} }));
    return {
        async send(message) {
            if (channel && socket) {
                socket.send(JSON.stringify({ event: EVENT, channel, data: message }));
                return null;
            }
            if (!relay) throw new Error('The page did not open a room channel.');
            const response = await page.request.post(relay.url, { headers: relay.headers, data: { ...relay.body, messages: [message] } });
            return response.status();
        },
    };
}
