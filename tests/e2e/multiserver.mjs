// End-to-end test: two users on two different app servers (for example two Octane servers, or two
// servers behind a load balancer) co-edit one entry.
//
//   CRAFT_PASSWORD=… URL_A=https://site:8443 URL_B=https://site:8444 ENTRY_PATH=… node tests/e2e/multiserver.mjs
//
// Each server has its own memory. The servers share only the database, the cache store (relay and
// write lock) and the broadcast service. The test checks the join, edits in both directions, the
// presence, and the save message, which the server of the user who saves sends.
import { launch } from './browser.mjs';
import { check, finish, inputOf, login, noticeText, ready, required, until, valueIs } from './helpers.mjs';

const { URL_A, URL_B, ENTRY_PATH } = required('URL_A', 'URL_B', 'ENTRY_PATH');
const USER_A = process.env.USER_A ?? 'e2e-a';
const USER_B = process.env.USER_B ?? 'e2e-b';

const status = (page) => page.evaluate(() => window.CraftMultiplayer?.status?.() ?? null);
/** The page's own "Save" button: not the one of a slideout. */
const saveButton = (page) => page.locator('craft-button[type=submit]:visible', { hasText: /^\s*Save\s*$/ }).first();

const browser = await launch();
const a = await login(browser, USER_A, ENTRY_PATH, URL_A);
const b = await login(browser, USER_B, ENTRY_PATH, URL_B);
console.log(`  A on ${new URL(a.url()).host}, B on ${new URL(b.url()).host}`);
check((await ready(a)) && (await ready(b)), 'A and B join the room on their own servers');
const [sa, sb] = [await status(a), await status(b)];
check(sa?.room === sb?.room, `Both are in the same room (${sa?.room} / ${sb?.room}, transport ${sa?.transport})`);
check(await until(a, (name) => window.CraftMultiplayer.status().members.some((m) => m.name === name), USER_B, 10000), 'A sees B in the room');

// A → B
await inputOf(a, ['fields', 'subtitle']).click();
await a.keyboard.press('ControlOrMeta+a');
await a.keyboard.type('From server A', { delay: 20 });
check(await valueIs(b, ['fields', 'subtitle'], 'From server A', 10000), 'B (server 2) gets A\'s edit (server 1)');

// B → A
await inputOf(b, ['fields', 'summary']).click();
await b.keyboard.press('ControlOrMeta+a');
await b.keyboard.type('From server B', { delay: 20 });
check(await valueIs(a, ['fields', 'summary'], 'From server B', 10000), 'A (server 1) gets B\'s edit (server 2)');

// Both at the same time, in the same field.
await inputOf(a, ['title']).click();
await a.keyboard.press('End');
await inputOf(b, ['title']).click();
await b.keyboard.press('End');
await Promise.all([a.keyboard.type(' AAAA', { delay: 40 }), b.keyboard.type(' BBBB', { delay: 40 })]);
await a.waitForTimeout(3000);
const [ta, tb] = [await inputOf(a, ['title']).inputValue(), await inputOf(b, ['title']).inputValue()];
// Both type at the same position, so the characters can interleave: count them.
const count = (text, ch) => text.split(ch).length - 1;
check(ta === tb && count(ta, 'A') === 4 && count(ta, 'B') === 4, `Typing at the same time merges, with every character once ("${ta}" / "${tb}")`);

// A saves on server 1; server 1 sends the message, and B on server 2 gets it.
await a.waitForTimeout(2500);
await saveButton(a).dispatchEvent('click');
const notice = await until(b, (name) => document.querySelector('.mp-notice')?.textContent?.includes(name) ?? false, USER_A, 15000);
check(notice, `B sees that A saved ("${await noticeText(b)}")`);

await browser.close();
finish();
