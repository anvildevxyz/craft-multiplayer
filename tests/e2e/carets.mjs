// End-to-end test: the caret display preference.
//
//   tests/run.sh carets
//   CRAFT_PASSWORD=… CRAFT_URL=… ENTRY_PATH=… node tests/e2e/carets.mjs
//
// B turns off "Show other people's carets" in the presence bar menu. A types in the rich text and in a
// plain text field: B sees no caret, no name tag and no selection, but the presence bar and the field
// ring. After a reload, the carets stay hidden. When B turns them on again, A's caret shows.
import { launch } from './browser.mjs';
import { appendToBody, check, finish, inputOf, open as openAs, ready, required, until } from './helpers.mjs';

const { ENTRY_PATH } = required('CRAFT_URL', 'ENTRY_PATH');
const USER_A = process.env.USER_A ?? 'e2e-a';
const USER_B = process.env.USER_B ?? 'e2e-b';

const browser = await launch();
const open = (user, name) => openAs(browser, user, name, ENTRY_PATH);
const a = await open(USER_A, 'A');
const b = await open(USER_B, 'B');
check((await ready(a)) && (await ready(b)), 'A and B join the room');

/** The number of remote carets, name tags and selections that B can see. */
const visibleMarks = () =>
    b.evaluate(() => [...document.querySelectorAll('.mp-caret, .mp-caret__name, .mp-selection')].filter((el) => el.checkVisibility()).length);
/** The number of carets, visible or not, that B's page drew (the remote edit reached B). */
const drawnCarets = () => b.evaluate(() => document.querySelectorAll('.mp-caret').length);
const caretBox = () => b.getByRole('checkbox', { name: 'Show other people’s carets' });

/** Waits until B sees a mark of this selector, and returns false after 8 s. */
const seesVisible = (selector) => until(b, (sel) => [...document.querySelectorAll(sel)].some((el) => el.checkVisibility()), selector, 8000);

/** A types in the rich text, and then in the subtitle, and selects in it (the subtitle keeps the focus). */
async function typeOnA(text) {
    await appendToBody(a, text);
    await inputOf(a, ['fields', 'subtitle']).click();
    await a.keyboard.type(text, { delay: 20 });
    await a.keyboard.press('Shift+Home');
    await b.waitForTimeout(1000);
}

// 1. With the default (shown), A's caret shows on B's page.
await typeOnA(' caret shown');
check(await seesVisible('.mp-caret'), 'B sees A\'s caret by default');

// 2. B turns the carets off in the menu.
const menuButton = b.getByRole('button', { name: 'Co-editing options' });
check((await menuButton.getAttribute('aria-expanded')) === 'false', 'the menu button has its state (closed)');
await menuButton.click();
check((await menuButton.getAttribute('aria-expanded')) === 'true', 'the menu opens');
check(await caretBox().isChecked(), 'the checkbox has an accessible name and is checked');
await caretBox().uncheck();
await b.keyboard.press('Escape');
check((await menuButton.getAttribute('aria-expanded')) === 'false', 'Escape closes the menu');

// 3. A remote edit: no caret, name tag or selection shows; the bar and the field ring stay.
await typeOnA(' caret hidden');
check((await drawnCarets()) > 0, 'B\'s page got A\'s caret');
check((await visibleMarks()) === 0, 'B sees no caret, name tag or selection after a remote edit');
check(await b.locator('.mp-bar').isVisible(), 'B still sees the presence bar');
check(await seesVisible('.mp-field-ring'), 'B still sees the field ring');

// 4. After a reload, the carets stay hidden.
// Craft can ask "leave with unsaved changes?": the user says yes. The login helper would dismiss it.
b.removeAllListeners('dialog');
b.on('dialog', (dialog) => dialog.accept().catch(() => {}));
await b.reload();
check(await ready(b), 'B joins again after the reload');
await typeOnA(' after reload');
check((await drawnCarets()) > 0, 'B\'s page got A\'s caret after the reload');
check((await visibleMarks()) === 0, 'B sees no caret after the reload');
await menuButton.click();
check(!(await caretBox().isChecked()), 'the checkbox is still off after the reload');

// 5. B turns them on again: A's caret shows.
await caretBox().check();
await typeOnA(' shown again');
check(await seesVisible('.mp-caret'), 'B sees A\'s caret again');

await browser.close();
finish();
