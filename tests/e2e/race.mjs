// Race test: two users start to type in a live entry at the same moment, so both of their provisional
// drafts are made at the same time. Counts the save requests that fail (HTTP 5xx).
//
//   CRAFT_PASSWORD=… RESET='<command>' ROUNDS=5 node tests/e2e/race.mjs
//
//   RESET  a shell command that resets the live entry and deletes its provisional drafts
//          (draft-reset.php with LIVE=1). It runs before each round.
// Without the plugin's write lock (MULTIPLAYER_WRITE_LOCK=false), MySQL can end one of the two
// draft creations with a deadlock.

import { launch } from './browser.mjs';
import { required, signIn } from './helpers.mjs';
import { execSync } from 'node:child_process';

const { CRAFT_URL: BASE, ENTRY_PATH } = required('CRAFT_URL', 'ENTRY_PATH');
const USER_A = process.env.USER_A ?? 'e2e-a';
const USER_B = process.env.USER_B ?? 'e2e-b';
const PASSWORD = process.env.CRAFT_PASSWORD;
const ROUNDS = Number(process.env.ROUNDS ?? 5);

if (!PASSWORD || !process.env.RESET) {
    console.error('Set CRAFT_PASSWORD and RESET.');
    process.exit(2);
}

const failures = [];
let saves = 0;

async function login(browser, user) {
    const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1400, height: 1100 } });
    const page = await context.newPage();
    page.on('response', (r) => {
        const url = r.url();
        if (r.request().method() !== 'POST' || !/\/actions\/(elements|nested-elements|multiplayer\/cards)\//.test(url)) return;
        saves++;
        if (r.status() >= 500) failures.push(`${user} HTTP ${r.status()} ${url.replace(BASE, '')}`);
    });
    await signIn(page, user, BASE);
    return page;
}

async function openEntry(page) {
    await page.goto(`${BASE}${ENTRY_PATH}`);
    await page.waitForFunction(() => window.CraftMultiplayer?.status()?.ready && window.CraftMultiplayer.status().form.length > 20, null, { timeout: 20000 });
}

const input = (page, handle) => page.locator(`#content-main [data-ui-control-path='["fields","${handle}"]'] input:not([type=hidden]), #content-main [data-ui-control-path='["fields","${handle}"]'] textarea`).first();

(async () => {
    const browser = await launch();
    const a = await login(browser, USER_A);
    const b = await login(browser, USER_B);
    for (let round = 1; round <= ROUNDS; round++) {
        execSync(process.env.RESET, { stdio: 'ignore' });
        await Promise.all([openEntry(a), openEntry(b)]);
        await a.waitForTimeout(1500);
        const before = failures.length;
        await Promise.all([input(a, 'subtitle').pressSequentially(`A${round}`, { delay: 15 }), input(b, 'summary').pressSequentially(`B${round}`, { delay: 15 })]);
        await a.waitForTimeout(5000);
        console.log(`round ${round}: ${failures.length - before} failed saves`);
    }
    await browser.close();
    for (const failure of failures) console.log(`  ${failure}`);
    console.log(`${failures.length} of ${saves} save requests failed.`);
    process.exit(failures.length ? 1 : 0);
})().catch((error) => {
    console.error(error);
    process.exit(1);
});
