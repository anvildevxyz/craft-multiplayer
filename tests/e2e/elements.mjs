// End-to-end test: co-editing of assets and user accounts. These have no drafts: the members edit the
// same form, and "Save" stores everyone's changes.
//
//   CRAFT_PASSWORD=… CRAFT_URL=… ASSET_PATH=/admin/assets/edit/<id> PROFILE=e2e-editor node tests/e2e/elements.mjs
//
// - A and B (admins) open the same asset: A's title typing shows at B, and two edits merge.
// - A saves: B gets the notice, and the stored title has the merged text.
// - A (admin) and the user PROFILE (with the co-edit permission) open PROFILE's account: they share it.
// - The viewer (no co-edit permission) edits their own account alone; with VIEWER_LANG=de the bar
//   shows the German text (lang/de/multiplayer.php).
import { launch } from './browser.mjs';
import { barText, check, finish, inputOf, login, noticeMatches, noticeText, ready, required, until, valueIs } from './helpers.mjs';

const { ASSET_PATH } = required('CRAFT_URL', 'ASSET_PATH');
const USER_A = process.env.USER_A ?? 'e2e-a';
const USER_B = process.env.USER_B ?? 'e2e-b';
const PROFILE = process.env.PROFILE ?? 'e2e-editor';
const VIEWER = process.env.VIEWER ?? 'e2e-viewer';

const browser = await launch();

const a = await login(browser, USER_A, ASSET_PATH);
const b = await login(browser, USER_B, ASSET_PATH);
check((await ready(a)) && (await ready(b)), 'A and B join the asset room');
const room = await a.evaluate(() => window.CraftMultiplayer.status().room);
check(/^multiplayer\.asset\.\d+\.\d+$/.test(room), `the room is the asset's (${room})`);
check(await until(b, () => /Live with/.test(document.querySelector('.mp-bar__label')?.textContent ?? '')), `B sees A in the bar (${await barText(b)})`);

const original = await inputOf(a, ['title']).inputValue();
await inputOf(a, ['title']).click();
await a.keyboard.press('ControlOrMeta+a');
await a.keyboard.type('Shared asset', { delay: 25 });
check(await valueIs(b, ['title'], 'Shared asset'), `B sees A's title typing (${await inputOf(b, ['title']).inputValue()})`);

await inputOf(b, ['title']).click();
await b.keyboard.press('End');
await b.keyboard.type(' by two', { delay: 25 });
const merged = 'Shared asset by two';
check(await valueIs(a, ['title'], merged), `A sees B's addition (${await inputOf(a, ['title']).inputValue()})`);

// A saves: B gets the notice, and the asset has the merged title.
await a.keyboard.press('ControlOrMeta+s');
check(await noticeMatches(b, /saved the changes of everyone/, 10000), `B gets the save notice (${await noticeText(b)})`);
const c = await login(browser, USER_A, ASSET_PATH);
check((await inputOf(c, ['title']).inputValue()) === merged, `the stored title is the merged one (${await inputOf(c, ['title']).inputValue()})`);
// Restore the title.
await ready(c);
await inputOf(c, ['title']).click();
await c.keyboard.press('ControlOrMeta+a');
await c.keyboard.type(original);
await c.keyboard.press('ControlOrMeta+s');
await c.waitForTimeout(1500);
await Promise.all([a.context().close(), b.context().close(), c.context().close()]);

const profileId = await (async () => {
    const p = await login(browser, PROFILE, '/admin/myaccount');
    const joined = await ready(p);
    const id = await p.evaluate(() => history.state?.page?.props?.canonicalId);
    check(joined, `${PROFILE} joins the room of their own account`);
    const admin = await login(browser, USER_A, `/admin/users/${id}`);
    const adminReady = await ready(admin);
    check(adminReady, `${USER_A} joins ${PROFILE}'s account room`);
    if (!adminReady) console.log('  admin page:', await admin.evaluate(() => JSON.stringify({ url: location.pathname, component: history.state?.page?.component, status: window.CraftMultiplayer?.status?.() ?? null, bar: document.querySelector('.mp-bar__label')?.textContent ?? null })));
    const rooms = [await p.evaluate(() => window.CraftMultiplayer.status()?.room), await admin.evaluate(() => window.CraftMultiplayer.status()?.room)];
    check(rooms[0] === rooms[1] && /^multiplayer\.user\.\d+\.\d+$/.test(rooms[0]), `both are in one user room (${rooms.join(', ')})`);
    const before = await inputOf(p, ['fullName']).inputValue();
    await inputOf(admin, ['fullName']).click();
    await admin.keyboard.press('ControlOrMeta+a');
    await admin.keyboard.type('Edited Together', { delay: 25 });
    check(await valueIs(p, ['fullName'], 'Edited Together'), `${PROFILE} sees the full name typing (${await inputOf(p, ['fullName']).inputValue()})`);
    // Leave without saving: the stored name stays.
    await inputOf(admin, ['fullName']).fill(before);
    await admin.waitForTimeout(800);
    await Promise.all([p.context().close(), admin.context().close()]);
    return id;
})();

// A user without the co-edit permission edits their own account alone.
const v = await login(browser, VIEWER, '/admin/myaccount');
// VIEWER_LANG=de: the viewer's language is German (the runner sets it), so the bar is translated.
const expected = process.env.VIEWER_LANG === 'de' ? 'keine Berechtigung' : 'permission to co-edit';
check(await until(v, (text) => (document.querySelector('.mp-bar__label')?.textContent ?? '').includes(text), expected, 10000), `${VIEWER} edits alone: no co-edit permission (${await barText(v)})`);
console.log(`  checked the account of user ${profileId}`);

await browser.close();
finish();
