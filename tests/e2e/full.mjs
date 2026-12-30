// End-to-end test: the editor limit of a room.
//
//   tests/run.sh full
//   CRAFT_PASSWORD=… CRAFT_URL=… ENTRY_PATH=… LIMIT_TWO=… node tests/e2e/full.mjs
//
// LIMIT_TWO sets the setting `maxEditors` to 2 (tests/fixtures/max-editors.php). tests/run.sh takes the
// limit away after the suite.
// A and B edit the live entry. A third editor (E, an editor of News with the co-edit permission) is
// refused: E's bar says "This live session is full: you edit alone." A second tab of A still gets in:
// the limit counts users, not tabs.
import { launch } from './browser.mjs';
import { barText, check, finish, fixture, open as openAs, openTab, ready, required, until } from './helpers.mjs';

const { ENTRY_PATH, LIMIT_TWO } = required('CRAFT_URL', 'ENTRY_PATH', 'LIMIT_TWO');
const USER_A = process.env.USER_A ?? 'e2e-a';
const USER_B = process.env.USER_B ?? 'e2e-b';
const EDITOR = process.env.EDITOR ?? 'e2e-editor';
const FULL = 'This live session is full: you edit alone.';

const browser = await launch();
const open = (user, name) => openAs(browser, user, name, ENTRY_PATH);
try {
    check(fixture(LIMIT_TWO) === 'saved', 'the room allows two editors');
    const a = await open(USER_A, 'A');
    const b = await open(USER_B, 'B');
    check((await ready(a)) && (await ready(b)), 'A and B join the live entry room');
    // The server reads the room's users from a cache of 5 s: give it the time to see B.
    await a.waitForTimeout(6000);

    const e = await open(EDITOR, 'E');
    check(await until(e, (text) => document.querySelector('.mp-bar__label')?.textContent.includes(text), FULL, 20000), `the third editor edits alone, with the notice (${await barText(e)})`);
    const users = await a.evaluate(() => [...new Set(window.CraftMultiplayer.session?.transport.members().map((m) => String(m.id)) ?? [])].length);
    check(users === 2, `A's room has two users, not E (${users})`);

    // A second tab of A, in A's browser (no new login): a member's tab always gets in.
    const a2 = await openTab(a, 'A2', ENTRY_PATH);
    check(await ready(a2), 'a second tab of A joins the full room');
    check(!(await barText(a2))?.includes(FULL), `the second tab of A has no notice (${await barText(a2)})`);
} finally {
    await browser.close();
}
finish();
