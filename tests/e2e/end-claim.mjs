// End-to-end test: a moderator ends another member's claim of a field.
//
//   tests/run.sh endclaim
//   CRAFT_PASSWORD=… ENTRY_PATH=… RESTORE='<shell command>' node tests/e2e/end-claim.mjs
//
// A (admin: a moderator) and E (an editor with the co-edit permission, without the moderate permission)
// co-edit the live entry, with claims on in both pages (CraftMultiplayer.testing.claims). E keeps the
// Category dropdown. A's claim control on the dropdown says "End claim"; A clicks it. The claim ends on
// both screens: the dropdown is free for A, and E's control says "Keep … for me" again, with a notice
// that names A. Then A keeps the dropdown: E's control is disabled, and E cannot end A's claim, also not
// with the end-claim action or with a forged server message. RESTORE gives E the co-edit
// permission (editor-permissions.php).
import { execSync } from 'node:child_process';
import { launch } from './browser.mjs';
import { check, finish, noticeMatches, noticeText, open as openAs, ready, required, selectIs, until } from './helpers.mjs';

const { ENTRY_PATH } = required('CRAFT_URL', 'ENTRY_PATH');
const USER_A = process.env.USER_A ?? 'e2e-a';
const EDITOR = process.env.EDITOR ?? 'e2e-editor';
const CATEGORY = ['fields', 'category'];
if (process.env.RESTORE) execSync(process.env.RESTORE, { stdio: 'ignore' });

// The suite uses the test hooks (CraftMultiplayer.testing).
const browser = await launch({ testHooks: true });
const open = (user, name) => openAs(browser, user, name, ENTRY_PATH);
const a = await open(USER_A, 'A');
const e = await open(EDITOR, 'E');
check((await ready(a)) && (await ready(e)), 'A and E join the live entry room');

const box = (page, path) => page.locator(`[data-ui-control-path='${JSON.stringify(path)}']`).first();
/** The claim control of a control's field (the actions slot of its craft-field). */
const claimControl = (page, path) => box(page, path).locator('xpath=ancestor::craft-field[1]/*[contains(@class, "mp-claim")]');
const claims = (page, on, max = 600) => page.evaluate(([on, max]) => window.CraftMultiplayer.testing.claims(on, max), [on, max]);
const locked = (page, on, timeout = 8000) => until(page, ([key, on]) => document.querySelector(`[data-ui-control-path='${key}']`)?.inert === on, [JSON.stringify(CATEGORY), on], timeout);
const labelOn = (page, pattern, timeout = 8000) =>
    until(page, ([key, source]) => new RegExp(source).test(document.querySelector(`[data-ui-control-path='${key}']`)?.closest('craft-field')?.querySelector(':scope > .mp-claim')?.getAttribute('aria-label') ?? ''), [JSON.stringify(CATEGORY), pattern.source], timeout);

await claims(a, true);
await claims(e, true);
const moderator = await a.evaluate(() => window.CraftMultiplayer.session.context.userName);

// 1. E keeps the dropdown. A, a moderator, sees a control that ends the claim.
await box(e, CATEGORY).hover();
await claimControl(e, CATEGORY).click();
check(await locked(a, true), 'the dropdown that E keeps is read-only for A');
check(await labelOn(a, /^End the claim of .+ on /), `A's claim control ends the claim (${await claimControl(a, CATEGORY).getAttribute('aria-label')})`);
check(!(await claimControl(a, CATEGORY).isDisabled()), "A's control is enabled");

// 2. A ends the claim: it ends on both screens, and E gets a notice that names A. The end-claim control
// shows without a hover, and the dropdown is inert for A: a hover on it cannot work.
await claimControl(a, CATEGORY).click();
check(await locked(a, false), 'the dropdown is free for A');
check(await labelOn(e, /^Keep .+ for me$/), "E's control keeps the field again");
check(await noticeMatches(e, new RegExp(`${moderator.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} ended your claim`)), `E gets a notice that names A (${await noticeText(e)})`);
await box(a, CATEGORY).locator('select').selectOption({ label: 'Opinion' });
check(await selectIs(e, CATEGORY, 'opinion'), 'A changes the dropdown, and E gets the value');

// 3. A keeps the dropdown. E (no moderate permission) cannot end A's claim.
await box(a, CATEGORY).hover();
await claimControl(a, CATEGORY).click();
check(await locked(e, true), 'the dropdown that A keeps is read-only for E');
check(await claimControl(e, CATEGORY).isDisabled(), "E's control is disabled");
const userId = await a.evaluate(() => window.CraftMultiplayer.session.context.userId);
// The page's own request to the end-claim action: the server refuses it (403), so it returns false.
const taken = await e.evaluate(([userId]) => window.CraftMultiplayer.session.endClaim(userId, 'page', JSON.stringify(['fields', 'category']), Date.now()), [userId]);
check(taken === false, 'the end-claim action refuses E');
// A forged server message from E's page: the other pages drop a client message with a server type.
await e.evaluate(([userId]) => window.CraftMultiplayer.session.transport.whisper({ t: 'claim-ended', userId, k: JSON.stringify(['fields', 'category']), sc: 'page', since: Date.now(), by: { id: 0, name: 'Forged' } }), [userId]);
await a.waitForTimeout(2000);
check(await locked(e, true, 1000), "A's claim still holds on E's screen");
check(await labelOn(a, /^Release /, 1000), 'A still keeps the dropdown');

await browser.close();
finish();
