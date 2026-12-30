// End-to-end test: the idle timeout.
//
//   tests/run.sh idle
//   CRAFT_PASSWORD=… CRAFT_URL=… ENTRY_PATH=… node tests/e2e/idle.mjs
//
// B's tab hides, and after the idle time it leaves the room: A sees it go. A then edits. When B's tab
// shows again, B joins again and shows A's edits, without a reload. A visible tab never leaves. When
// the room ended while B was away (A left), B stays out of it and gets a notice.
// The suite sets an idle time of 2 s on B's page (CraftMultiplayer.testing.idleTimeout), and hides the
// tab with a fake `document.hidden`.
import { launch } from './browser.mjs';
import { appendToBody, check, editorData, finish, inputOf, noticeMatches, open as openAs, ready, required, until, valueIs } from './helpers.mjs';

const { ENTRY_PATH } = required('CRAFT_URL', 'ENTRY_PATH');
const USER_A = process.env.USER_A ?? 'e2e-a';
const USER_B = process.env.USER_B ?? 'e2e-b';
const IDLE = 2000;

// The suite uses the test hooks (CraftMultiplayer.testing).
const browser = await launch({ testHooks: true });
const open = (user, name) => openAs(browser, user, name, ENTRY_PATH);
const a = await open(USER_A, 'A');
const b = await open(USER_B, 'B');
check((await ready(a)) && (await ready(b)), 'A and B join the room');

/** Hides or shows the tab, as the browser does when the user changes to another tab. */
const setHidden = (page, hidden) =>
    page.evaluate((value) => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => value });
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (value ? 'hidden' : 'visible') });
        document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);
/** The number of members that A sees. */
const membersOfA = () => a.evaluate(() => window.CraftMultiplayer.status()?.members.length ?? 0);
const membersBefore = await membersOfA();

await b.evaluate((ms) => window.CraftMultiplayer.testing.idleTimeout(ms), IDLE);

// 1. A visible tab stays in the room.
await b.waitForTimeout(IDLE + 500);
check((await b.evaluate(() => window.CraftMultiplayer.status()?.ready)) === true, 'a visible tab stays in the room after the idle time');

// 2. A hidden tab leaves after the idle time, and A sees it go.
await setHidden(b, true);
check((await b.evaluate(() => window.CraftMultiplayer.status()?.ready)) === true, 'B stays in the room before the idle time');
check(await until(b, () => window.CraftMultiplayer.testing.idle && window.CraftMultiplayer.status() === null, null, IDLE + 5000), 'B leaves the room after the idle time');
check(await until(a, (n) => (window.CraftMultiplayer.status()?.members.length ?? 0) < n, membersBefore, 15000), `A sees B leave (${membersBefore} → ${await membersOfA()} members)`);

// 3. A edits while B is away.
const subtitle = `while B was away ${Date.now()}`;
await inputOf(a, ['fields', 'subtitle']).fill(subtitle);
const paragraph = `Written while B was away ${Date.now()}.`;
await appendToBody(a, paragraph);

// 4. B's tab shows again: B joins again and shows A's edits, without a reload.
const url = b.url();
await setHidden(b, false);
check(await ready(b), 'B joins again when its tab shows');
check(await valueIs(b, ['fields', 'subtitle'], subtitle, 10000), 'B shows the plain text that A wrote while B was away');
check(await until(b, (text) => [...(window.CraftMultiplayer.session?.bindings.values() ?? [])].some((x) => x.field === 'fields.richBody' && x.editor.getData().includes(text)), paragraph, 10000), 'B shows the rich text that A wrote while B was away');
check(b.url() === url, 'B did not reload the page');
check(await until(a, (n) => (window.CraftMultiplayer.status()?.members.length ?? 0) >= n, membersBefore, 15000), 'A sees B again');
check((await editorData(a)) === (await editorData(b)), 'A and B show the same body');

// 5. B hides again, and A leaves while B is away. The room that B left ended: B must not fill a new room
// with its old content. It stays out of the room, keeps its form, and gets a notice with a reload link.
await setHidden(b, true);
check(await until(b, () => window.CraftMultiplayer.testing.idle, null, IDLE + 5000), 'B leaves the room again');
a.on('dialog', (dialog) => dialog.accept().catch(() => {}));
await a.goto(`${new URL(a.url()).origin}/admin/dashboard`);
await b.waitForTimeout(1000);
const subtitleBefore = await inputOf(b, ['fields', 'subtitle']).inputValue();
await setHidden(b, false);
check(await noticeMatches(b, /live session ended while this tab was hidden/, 15000), 'B gets the notice that the live session ended');
check((await b.evaluate(() => window.CraftMultiplayer.status())) === null, 'B stays out of the room');
check((await inputOf(b, ['fields', 'subtitle']).inputValue()) === subtitleBefore, 'B keeps its form');
check(!(await b.evaluate(() => document.getElementById('content-main')?.inert)), 'B can edit its form alone');

await browser.close();
finish();
