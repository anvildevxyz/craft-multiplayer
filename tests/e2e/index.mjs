// End-to-end test: the entry index shows the avatars of the users who edit an entry now.
//
//   CRAFT_PASSWORD=… ENTRY_PATH=… ENTRY_ID=… node tests/e2e/index.mjs
//
// A edits the live entry. B opens the entry index of its section: the entry's row has A's avatar, with
// the accessible name "{A} edits this entry". A click on it opens the entry, and B joins A's room. The
// viewer (no co-edit permission) sees no avatars.
import { launch } from './browser.mjs';
import { check, finish, login, open as openAs, ready, required, until } from './helpers.mjs';

const { ENTRY_PATH, ENTRY_ID } = required('CRAFT_URL', 'ENTRY_PATH', 'ENTRY_ID');
const INDEX_PATH = process.env.INDEX_PATH ?? ENTRY_PATH.replace(/\/[^/]+$/, '');
const USER_A = process.env.USER_A ?? 'e2e-a';
const USER_B = process.env.USER_B ?? 'e2e-b';
const VIEWER = process.env.VIEWER ?? 'e2e-viewer';
const AVATAR = `[data-index-id="${ENTRY_ID}"] [data-mp-index] a`;

const browser = await launch();
const a = await openAs(browser, USER_A, 'A', ENTRY_PATH);
check(await ready(a), 'A joins the live entry room');
const nameA = await a.evaluate(() => window.CraftMultiplayer.session.context.userName);

const b = await login(browser, USER_B, INDEX_PATH);
check(await until(b, (selector) => Boolean(document.querySelector(selector)), AVATAR, 20000), `B's entry index shows an avatar in the entry's row (${INDEX_PATH})`);
const label = await b.locator(AVATAR).first().getAttribute('aria-label');
check(label === `${nameA} edits this entry`, `the avatar's accessible name names A (${label})`);
check((await b.locator(`[data-index-id="${ENTRY_ID}"] [data-mp-index] a`).count()) === 1, 'the row has one avatar: B is not in it');

// A click opens the entry, and B joins the room at once.
await b.locator(AVATAR).first().click();
await b.waitForURL((url) => url.pathname === ENTRY_PATH.split('?')[0], { timeout: 15000 }).catch(() => {});
check(await ready(b), `the click opens the entry and B joins the room (${new URL(b.url()).pathname})`);
const rooms = await Promise.all([a, b].map((page) => page.evaluate(() => window.CraftMultiplayer.session?.context.room)));
check(rooms[0] && rooms[0] === rooms[1], `A and B are in the same room (${rooms.join(', ')})`);

const viewer = await login(browser, VIEWER, INDEX_PATH);
await viewer.waitForSelector(`[data-index-id="${ENTRY_ID}"]`, { timeout: 15000 }).catch(() => {});
await viewer.waitForTimeout(3000);
check((await viewer.locator('[data-mp-index]').count()) === 0, 'the viewer (no co-edit permission) sees no avatars');

await browser.close();
finish();
