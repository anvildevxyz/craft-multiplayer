// End-to-end test: soft locks and claims on value fields.
//
//   tests/run.sh locks
//   CRAFT_PASSWORD=… CRAFT_URL=… ENTRY_PATH=… node tests/e2e/locks.mjs
//
// The test turns soft locks on in both pages (CraftMultiplayer.testing.softLocks), not in the settings.
// A focuses the Category dropdown: B sees "A is editing" on it, the field is read-only for B, and B's
// live region tells it. The lock ends when A leaves the field, after the idle time, and when A closes
// the page. A text field never locks. A claim ("Keep for me", CraftMultiplayer.testing.claims) keeps the
// dropdown read-only for B with A's name and start time, until A releases it with one click, the maximum
// time ends, or A closes the page. With both off, nothing locks and the field has no claim control.
import { launch } from './browser.mjs';
import { check, finish, inputOf, open as openAs, ready, required, selectIs, until } from './helpers.mjs';

const { ENTRY_PATH } = required('CRAFT_URL', 'ENTRY_PATH');
const USER_A = process.env.USER_A ?? 'e2e-a';
const USER_B = process.env.USER_B ?? 'e2e-b';
const CATEGORY = ['fields', 'category'];

// The suite uses the test hooks (CraftMultiplayer.testing).
const browser = await launch({ testHooks: true });
const open = (user, name) => openAs(browser, user, name, ENTRY_PATH);
let a = await open(USER_A, 'A');
const b = await open(USER_B, 'B');
check((await ready(a)) && (await ready(b)), 'A and B join the room');

const box = (page, path) => page.locator(`[data-ui-control-path='${JSON.stringify(path)}']`).first();
const softLocks = (page, on, idle = 60) => page.evaluate(([on, idle]) => window.CraftMultiplayer.testing.softLocks(on, idle), [on, idle]);
/** Is the control read-only (inert) on the page? */
const inert = (page, path) => box(page, path).evaluate((el) => el.inert);
const lockedOnB = (locked, path = CATEGORY, timeout = 8000) =>
    until(b, ([key, locked]) => document.querySelector(`[data-ui-control-path='${key}']`)?.inert === locked, [JSON.stringify(path), locked], timeout);
const claims = (page, on, max = 60) => page.evaluate(([on, max]) => window.CraftMultiplayer.testing.claims(on, max), [on, max]);
/** The claim control of a control's field (the actions slot of its craft-field). */
const claimControl = (page, path) => box(page, path).locator('xpath=ancestor::craft-field[1]/*[contains(@class, "mp-claim")]');
const statusOnB = () => b.evaluate(() => document.querySelector('.mp-announce')?.textContent ?? '');
/**
 * Waits until B's live region has a text. The testing hook turns the locks on after the page loads, so
 * the first lock makes the live region, and the region gets its text 100 ms later (announce()).
 */
const statusOnBHas = (text) => until(b, (part) => (document.querySelector('.mp-announce')?.textContent ?? '').includes(part), text, 3000);
/** A leaves the dropdown: A focuses the subtitle (a text field). */
const leaveOnA = () => inputOf(a, ['fields', 'subtitle']).click();

await softLocks(a, true);
await softLocks(b, true);

// 1. A focuses the dropdown: B sees "A is editing", the field is read-only for B, and the live region tells it.
await box(a, CATEGORY).locator('select').focus();
check(await lockedOnB(true), 'the dropdown is read-only for B while A has it in focus');
check(await until(b, () => [...document.querySelectorAll('.mp-field-name')].some((el) => el.textContent.includes('is editing'))), 'B sees "A is editing" on the dropdown');
check(await statusOnBHas('is editing'), `B's live region tells of the lock (${await statusOnB()})`);
const tried = await box(b, CATEGORY).locator('select').selectOption({ label: 'Opinion' }, { timeout: 1500 }).then(() => true, () => false);
check(!tried || (await inert(b, CATEGORY)), 'B cannot change the locked dropdown');

// 2. A changes the value and leaves the field: the lock ends, and B can change it at once.
await box(a, CATEGORY).locator('select').selectOption({ label: 'Review' });
await leaveOnA();
check(await lockedOnB(false, CATEGORY, 3000), 'the lock ends when A leaves the dropdown');
check(await statusOnBHas('free again'), `B's live region tells that the field is free (${await statusOnB()})`);
await box(b, CATEGORY).locator('select').selectOption({ label: 'News' });
check(await selectIs(a, CATEGORY, 'news'), 'B changes the dropdown, and A gets the value');

// 3. A text field never locks.
await leaveOnA();
await b.waitForTimeout(1500);
check(!(await inert(b, ['fields', 'subtitle'])), 'the subtitle (a text field) is not locked for B while A has it in focus');
check(!(await inert(b, ['title'])), 'the title is not locked');

// 4. The lock ends after the idle time.
await softLocks(a, true, 2);
await box(a, CATEGORY).locator('select').focus();
check(await lockedOnB(true), 'A has the lock again');
check(await lockedOnB(false, CATEGORY, 6000), 'the lock ends after 2 s without input');

// 5. Claims: A keeps the dropdown, B sees who and since when, and A releases it with one click.
await softLocks(a, false);
await softLocks(b, false);
await claims(a, true);
await claims(b, true);
await leaveOnA();
const keep = claimControl(a, CATEGORY);
check((await keep.getAttribute('aria-label'))?.includes('for me'), `the claim control has an accessible name (${await keep.getAttribute('aria-label')})`);
await box(a, CATEGORY).hover();
await keep.click();
check(await lockedOnB(true), 'the kept dropdown is read-only for B, without A in the field');
check(await until(b, (key) => /^Kept by .+ since /.test(document.querySelector(`[data-ui-control-path='${key}']`)?.closest('craft-field')?.querySelector(':scope > .mp-claim')?.textContent ?? ''), JSON.stringify(CATEGORY)), "B sees the holder's name and the start time of the claim");
// B is an admin, so a moderator: B's control ends A's claim and cannot keep the field for B. The
// end-claim suite checks that the control is disabled for a member who is not a moderator.
const endLabel = (await claimControl(b, CATEGORY).getAttribute('aria-label')) ?? '';
check(/^End the claim of /.test(endLabel), `B's claim control cannot keep the field while A keeps it (${endLabel})`);
check(await statusOnBHas('keeps'), `B's live region tells of the claim (${await statusOnB()})`);
check((await keep.getAttribute('aria-label'))?.startsWith('Release'), `A's control releases the field (${await keep.getAttribute('aria-label')})`);
await keep.click();
check(await lockedOnB(false, CATEGORY, 3000), 'one click releases the claim on B\'s screen');

// 6. A claim ends at its maximum time.
await claims(a, true, 3);
await keep.click();
check(await lockedOnB(true), 'A keeps the dropdown again');
check(await lockedOnB(false, CATEGORY, 10000), 'the claim ends after its maximum time (3 s)');

// 7. A soft lock and a claim end when A closes the page.
await claims(a, true, 600);
await claims(b, true, 600);
await softLocks(a, true, 60);
await softLocks(b, true, 60);
await keep.click();
await box(a, CATEGORY).locator('select').focus();
check(await lockedOnB(true), 'A has the lock and the claim');
await a.close({ runBeforeUnload: false });
check(await lockedOnB(false, CATEGORY, 10000), 'the lock and the claim end when A closes the page');

// 8. With soft locks and claims off, nothing locks, and the field has no claim control.
a = await open(USER_A, 'A');
check(await ready(a), 'A joins again');
await softLocks(a, false);
await softLocks(b, false);
await claims(a, false);
await claims(b, false);
await box(a, CATEGORY).locator('select').focus();
await b.waitForTimeout(2000);
check(!(await inert(b, CATEGORY)), 'with soft locks off, the dropdown is not locked for B');
check((await claimControl(a, CATEGORY).count()) === 0, 'with claims off, the field has no claim control');

await browser.close();
finish();
