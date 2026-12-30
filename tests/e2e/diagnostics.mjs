// End-to-end test: the "Test connection" button of the plugin settings.
//
//   CRAFT_PASSWORD=… CRAFT_URL=… node tests/e2e/diagnostics.mjs
//
// An admin clicks the button. The server checks and the browser checks show in one list.
// 1. With the transport of the project: no check fails. With a WebSocket (Reverb, Soketi), the WebSocket
//    check and the client event check pass. With the HTTP relay (`http`, or the fallback of `auto`), the
//    relay check passes.
// 2. The relay: the page's config says `http` (the suite changes the config answer). The relay check
//    passes in the admin's test room.
// 3. A wrong port: the config answer has another WebSocket port. The WebSocket check fails, and its
//    message names the host and the port.
// Needs a transport that is not `off`. Parts 1 (WebSocket) and 3 need a WebSocket server with its own host.

import { launch } from './browser.mjs';
import { check, finish, login, required } from './helpers.mjs';

required('CRAFT_URL');
const ADMIN = process.env.USER_A ?? 'e2e-a';
const SETTINGS = '/admin/settings/plugins/multiplayer';
const WRONG_PORT = 65111;

const browser = await launch();
const page = await login(browser, ADMIN, SETTINGS);
const config = await page.evaluate(() => fetch('/admin/actions/multiplayer/config', { headers: { Accept: 'application/json' } }).then((r) => r.json()));
if (!config.enabled) {
    console.log(`  skipped: co-editing is off (${config.reason})`);
    await browser.close();
    finish();
}

/** Clicks the button and returns the results: { name: { status, text } }, after the browser checks. */
async function runChecks() {
    // The list of the last run goes first: the wait below must find the list of this run.
    await page.evaluate(() => document.querySelector('[data-multiplayer-results]')?.replaceChildren());
    await page.getByRole('button', { name: 'Test connection' }).click();
    await page.waitForSelector('[data-multiplayer-results] li[data-check="httpRelay"]', { timeout: 60000 });
    return page.evaluate(() =>
        Object.fromEntries(
            [...document.querySelectorAll('[data-multiplayer-results] li')].map((row) => [row.dataset.check, { status: row.dataset.status, text: row.textContent }]),
        ),
    );
}

/** Changes the page's config answer (the browser checks load it on each run). null: the real answer. */
async function withConfig(change) {
    await page.unroute('**/multiplayer/config*');
    if (!change) return;
    await page.route('**/multiplayer/config*', async (route) => {
        const response = await route.fetch();
        route.fulfill({ response, json: change(await response.json()) });
    });
}

const summary = (results) => Object.entries(results).map(([name, r]) => `${name} ${r.status}`).join(', ');

// 1. The project's own transport.
let results = await runChecks();
const fails = Object.entries(results).filter(([, r]) => r.status === 'fail');
check(fails.length === 0, `No check fails with the project's transport (${fails.map(([name, r]) => `${name}: ${r.text}`).join(' | ') || summary(results)})`);
if (config.mode === 'echo') {
    check(results.websocket?.status === 'pass', `The WebSocket check passes (${results.websocket?.text})`);
    check(results.clientEvents?.status === 'pass', `The client event check passes (${results.clientEvents?.text})`);
}
if (config.mode === 'http' || config.fallback) check(results.httpRelay?.status === 'pass', `The relay check passes (${results.httpRelay?.text})`);

// 2. The relay.
await withConfig((c) => ({ ...c, mode: 'http', http: c.http ?? c.fallback?.http ?? {}, fallback: undefined, echo: undefined }));
results = await runChecks();
check(results.httpRelay?.status === 'pass', `The relay check passes on the HTTP relay (${results.httpRelay?.text})`);
check(results.websocket?.status === 'skip', `The WebSocket check is skipped on the HTTP relay (${results.websocket?.status})`);

// 3. A wrong port.
if (config.mode === 'echo' && config.echo?.wsHost) {
    await withConfig((c) => ({ ...c, echo: { ...c.echo, wsPort: WRONG_PORT, wssPort: WRONG_PORT } }));
    results = await runChecks();
    check(results.websocket?.status === 'fail', `The WebSocket check fails with a wrong port (${results.websocket?.status})`);
    check(results.websocket?.text.includes(`${config.echo.wsHost}:${WRONG_PORT}`), `Its message names the host and the port (${results.websocket?.text})`);
    check(results.clientEvents?.status === 'skip', `The client event check does not run (${results.clientEvents?.status})`);
} else {
    console.log('  skipped: the wrong port (needs a WebSocket server with its own host)');
}
await browser.close();
finish();
