// End-to-end test for applying a shared draft while another user still edits it.
//
//   CRAFT_PASSWORD=… MAKE_DRAFT='<command>' STATE='<command>' node tests/e2e/apply.mjs
//
// A and B co-edit a fresh shared draft of the live entry. B types, then A clicks "Apply draft". The
// entry must have B's text. B's session must end with a notice that links to the entry, and B's page
// must not keep sending edits into the room.
//   MAKE_DRAFT  a shell command that makes a fresh shared draft and prints {"draftId": …} as JSON
//               (tests/fixtures/make-draft.php). Applying it deletes it.
//   STATE       a shell command that prints the live entry as JSON (tests/fixtures/entry-state.php).

import { launch } from './browser.mjs';
import { fixture, required, signIn } from './helpers.mjs';

const { CRAFT_URL: BASE, ENTRY_PATH } = required('CRAFT_URL', 'ENTRY_PATH');
const ENTRY_ID = ENTRY_PATH.match(/\/(\d+)-[^/]*$/)?.[1];
const USER_A = process.env.USER_A ?? 'e2e-a';
const USER_B = process.env.USER_B ?? 'e2e-b';
const PASSWORD = process.env.CRAFT_PASSWORD;

if (!PASSWORD || !process.env.MAKE_DRAFT || !process.env.STATE) {
    console.error('Set CRAFT_PASSWORD, MAKE_DRAFT and STATE.');
    process.exit(2);
}

let failed = 0;
// The test step, recorded with each failed request.
let step = 'open';
const check = (ok, label) => {
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
};
// SLOW multiplies the fixed waits, for a slow machine or transport (CI with the HTTP relay: 2).
const settle = (page, ms = 800) => page.waitForTimeout(ms * Number(process.env.SLOW || 1));

async function open(browser, user, path) {
    const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1400, height: 1100 } });
    const page = await context.newPage();
    page.failed = [];
    page.on('console', (m) => {
        if (m.text().includes('[multiplayer]') || m.type() === 'error') console.log(`  [${user} console.${m.type()}] ${m.text().slice(0, 200)}`);
    });
    page.on('pageerror', (e) => console.log(`  [${user} pageerror] ${e.message}`));
    // After the login: a login that Craft refuses with HTTP 429 and signIn() tries again is not a fail of the plugin.
    await signIn(page, user, BASE);
    page.on('response', (r) => {
        if (r.request().method() === 'POST' && r.status() >= 400) page.failed.push(`${r.status()} ${r.url().replace(BASE, '')} (${step})`);
    });
    await page.goto(`${BASE}${path}`);
    await page.waitForFunction(() => window.CraftMultiplayer?.status()?.ready && window.CraftMultiplayer.status().form.length > 20, null, { timeout: 20000 });
    return page;
}

const textInput = (page, handle) => page.locator(`#content-main [data-ui-control-path='["fields","${handle}"]'] input:not([type=hidden]), #content-main [data-ui-control-path='["fields","${handle}"]'] textarea`).first();
const room = (page) => page.evaluate(() => window.CraftMultiplayer.status()?.room ?? null);

(async () => {
    const { draftId } = fixture(process.env.MAKE_DRAFT);
    const path = `${ENTRY_PATH}?draftId=${draftId}`;
    const browser = await launch();
    const a = await open(browser, USER_A, path);
    const b = await open(browser, USER_B, path);
    // The room name ends with the site ID of the page.
    const draftRoom = await room(a);
    const site = draftRoom?.split('.').pop();
    check(new RegExp(`^multiplayer\\.draft\\.${draftId}\\.\\d+$`).test(draftRoom ?? '') && (await room(b)) === draftRoom, `Both users are in the draft room (${draftRoom})`);

    const text = `Applied text ${Date.now()}`;
    await textInput(b, 'subtitle').fill(text);
    await settle(a, 2500);
    check((await textInput(a, 'subtitle').inputValue()) === text, 'A sees B\'s text');

    // A applies the draft.
    step = 'apply';
    await a.locator('craft-button:visible', { hasText: /^\s*Apply draft\s*$/ }).first().dispatchEvent('click');
    await a.waitForURL((url) => !url.href.includes(`draftId=${draftId}`), { timeout: 15000 }).catch(() => {});
    await settle(a, 2500);
    console.log(`  A is now on ${a.url().replace(BASE, '')}`);
    check(fixture(process.env.STATE).subtitle === text, 'The entry has B\'s text');

    // B learns that the draft is gone.
    step = 'notice';
    await b.waitForSelector('.mp-notice', { timeout: 10000 }).catch(() => {});
    const notice = await b.locator('.mp-notice').textContent().catch(() => null);
    check(!!notice?.includes(USER_A) && notice.includes('applied this draft'), `B sees who applied the draft: "${notice}"`);
    const href = await b.locator('.mp-notice a').getAttribute('href').catch(() => null);
    check(!!href && href.includes(`/${ENTRY_ID}-`) && !href.includes('draftId'), `The notice links to the entry (${href})`);
    check((await b.evaluate(() => window.CraftMultiplayer.session)) === null, 'B\'s session ended');
    check((await b.locator('.mp-bar').count()) === 0, 'B\'s presence bar is gone');

    // B's form takes no more input: the draft does not exist any more.
    step = 'type after apply';
    check(await b.locator('#content-main').evaluate((el) => el.inert), 'B\'s form is inert');
    // Real keystrokes: a click cannot reach an inert field, so the text goes nowhere. (fill() would set
    // the value with a script, which WebKit allows even on an inert field.)
    await textInput(b, 'summary').click({ timeout: 2000 }).catch(() => {});
    await b.keyboard.type('typed after the apply');
    await settle(b, 3000);
    check((await textInput(b, 'summary').inputValue()) !== 'typed after the apply', 'B cannot type into the applied draft');
    check((await b.evaluate(() => window.CraftMultiplayer.session)) === null, 'B does not join the closed room again');
    check(b.failed.length === 0, `B's page sends no failed requests (${JSON.stringify(b.failed)})`);

    // The link opens the entry, and B is in the entry room there.
    await b.locator('.mp-notice a').click();
    await b.waitForFunction(() => window.CraftMultiplayer?.status()?.ready, null, { timeout: 20000 }).catch(() => {});
    check((await room(b)) === `multiplayer.entry.${ENTRY_ID}.${site}`, `After the link, B is in the live entry room (${await room(b)})`);
    check(!(await b.locator('#content-main').evaluate((el) => el.inert)), 'B can edit the entry again');

    await browser.close();
    console.log(failed ? `${failed} checks failed.` : 'All checks passed.');
    process.exit(failed ? 1 : 0);
})().catch((error) => {
    console.error(error);
    process.exit(1);
});
