// End-to-end test of an entry with two sites (MultiSiteSeeder: site `de`).
//
//   CRAFT_PASSWORD=… ENTRY_PATH=… SITE=de SITE_ONLY_USER=e2e-siteone node tests/e2e/multisite.mjs
//
// - A and B on the same site share one room; A's typing shows at B.
// - A on the primary site and B on `de` are in two rooms: A's typing does not reach B.
// - A saves on the primary site: B (on `de`) gets the notice about shared fields, and keeps the card
//   that B added and did not save.
// - A user who may edit only the primary site cannot join the room of `de`.
import { launch } from './browser.mjs';
import { barText, check, finish, inputOf, login, noticeMatches, noticeText, ready, required, until, valueIs } from './helpers.mjs';

const { ENTRY_PATH } = required('CRAFT_URL', 'ENTRY_PATH');
const SITE = process.env.SITE ?? 'de';
const USER_A = process.env.USER_A ?? 'e2e-a';
const USER_B = process.env.USER_B ?? 'e2e-b';
const SITE_ONLY_USER = process.env.SITE_ONLY_USER ?? 'e2e-siteone';
const onSite = `${ENTRY_PATH}?site=${SITE}`;
const room = (page) => page.evaluate(() => window.CraftMultiplayer.status()?.room ?? null);
const cardIds = (page) => page.evaluate(() => (window.CraftMultiplayer.session.form.read(['fields', 'cards'])?.value ?? []).map(String));

const browser = await launch();

// Same site: one room.
const a = await login(browser, USER_A, onSite);
const b = await login(browser, USER_B, onSite);
check((await ready(a)) && (await ready(b)), `A and B join the room of site ${SITE}`);
const [roomA, roomB] = [await room(a), await room(b)];
check(roomA === roomB, `A and B share one room (${roomA})`);
await inputOf(a, ['title']).click();
await a.keyboard.press('ControlOrMeta+a');
await a.keyboard.type('Titel auf Deutsch', { delay: 20 });
check(await valueIs(b, ['title'], 'Titel auf Deutsch'), `B sees A's title on site ${SITE} (${await inputOf(b, ['title']).inputValue()})`);

// Two sites: two rooms.
await a.goto(`${new URL(a.url()).origin}${ENTRY_PATH}`);
check(await ready(a), 'A joins the room of the primary site');
const roomPrimary = await room(a);
check(roomPrimary !== roomB && roomPrimary?.replace(/\.\d+$/, '') === roomB?.replace(/\.\d+$/, ''), `the primary site has its own room (${roomPrimary} and ${roomB})`);
check(await until(b, () => /Nobody else/.test(document.querySelector('.mp-bar__label')?.textContent ?? '')), `B is alone in the room of site ${SITE} (${await barText(b)})`);
const primaryTitle = await inputOf(a, ['title']).inputValue();
await inputOf(a, ['title']).click();
await a.keyboard.press('End');
await a.keyboard.type(' (primary)', { delay: 20 });
await b.waitForTimeout(1500);
check((await inputOf(b, ['title']).inputValue()) === 'Titel auf Deutsch', `A's typing on the primary site does not reach B (${await inputOf(b, ['title']).inputValue()})`);

// B adds a card on the second site and does not save.
await b.getByRole('tab', { name: 'More fields' }).click();
const cardsBefore = await cardIds(b);
const add = b.locator(`[data-ui-control-path='["fields","cards"]'] craft-button`, { hasText: 'New entry' }).last();
await add.scrollIntoViewIfNeeded();
await add.click({ force: true });
const panel = b.locator('.slideout-panel').last();
await panel.locator('form.slideout-screen').waitFor({ timeout: 10000 });
await panel.locator('input[name="fields[blockText]"]').fill(`Card on ${SITE}`);
await panel.locator('craft-button[type=submit]').click();
await b.locator('.slideout-panel').waitFor({ state: 'detached', timeout: 10000 }).catch(() => b.keyboard.press('Escape'));
check(
    await until(b, (n) => (window.CraftMultiplayer.session.form.read(['fields', 'cards'])?.value ?? []).length === n, cardsBefore.length + 1, 10000),
    `B's card list has B's new card (${await cardIds(b)})`,
);
const cardsAdded = await cardIds(b);

// A saves on the primary site: B hears about it.
await a.keyboard.press('ControlOrMeta+s');
check(
    await noticeMatches(b, /another site/, 12000),
    `B gets the notice about a save on another site (${await noticeText(b)})`,
);
console.log(`  primary title was "${primaryTitle}"`);
// The other site's save must not reset this room's card lists to the saved ones.
await b.waitForTimeout(3000);
check(JSON.stringify(await cardIds(b)) === JSON.stringify(cardsAdded), `B keeps the card that B did not save (${cardsAdded} → ${await cardIds(b)})`);

// A user who may edit only the primary site.
const s = await login(browser, SITE_ONLY_USER, ENTRY_PATH);
check(await ready(s), `${SITE_ONLY_USER} joins the room of the primary site`);
await s.goto(`${new URL(s.url()).origin}${onSite}`);
await s.waitForTimeout(4000);
const state = await s.evaluate(() => ({ status: window.CraftMultiplayer?.status() ?? null, bar: document.querySelector('.mp-bar__label')?.textContent ?? null }));
// Craft shows a site that the user may not edit as another site (or read-only), so the page is in
// another room, or none; or the server refuses the room.
const inSiteRoom = state.status?.room === roomB && state.status?.ready && !/cannot join|permission/.test(state.bar ?? '');
check(!inSiteRoom, `${SITE_ONLY_USER} is not in the room of site ${SITE} (room ${state.status?.room ?? 'none'}: ${state.bar})`);

await browser.close();
finish();
