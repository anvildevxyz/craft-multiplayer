// End-to-end test: follow mode.
//
//   tests/run.sh follow
//   CRAFT_PASSWORD=… CRAFT_URL=… ENTRY_PATH=… node tests/e2e/follow.mjs
//
// B clicks A's avatar and follows A: through the "Content" tab, the "More fields" tab, and the slideout
// of a card. A scroll ends follow mode. Escape and a second click on the avatar end it too, and when A
// leaves, B gets a notice. Needs the test content of MultiplayerDemoSeeder (two tabs, the cards field).
import { launch } from './browser.mjs';
import { check, finish, inputOf, noticeMatches, open as openAs, ready, required, until } from './helpers.mjs';

const { ENTRY_PATH } = required('CRAFT_URL', 'ENTRY_PATH');
const USER_A = process.env.USER_A ?? 'e2e-a';
const USER_B = process.env.USER_B ?? 'e2e-b';

const browser = await launch();
const open = (user, name) => openAs(browser, user, name, ENTRY_PATH);
const a = await open(USER_A, 'A');
const b = await open(USER_B, 'B');
check((await ready(a)) && (await ready(b)), 'A and B join the room');

const avatarOfA = () => b.locator('.mp-bar__people button').first();
/** Waits until follow mode ended on B's page (no indicator). */
const stopped = (ms = 3000) => until(b, () => !document.querySelector('.mp-follow'), null, ms);
const following = () => b.evaluate(() => document.querySelector('.mp-follow__text')?.textContent ?? null);
/** Waits until a field of B's page (in a scope's root) is in the viewport. */
const inViewOnB = (path, inSlideout = false) =>
    until(b, ([p, slide]) => {
        const all = [...document.querySelectorAll(`[data-ui-control-path='${JSON.stringify(p)}']`)];
        const el = all.find((x) => Boolean(x.closest('.slideout-panel')) === slide);
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.height > 0 && r.top < innerHeight && r.bottom > 0;
    }, [path, inSlideout], 10000);
/** A goes to a field: a click, as the user does. */
const focusOnA = async (path, root = a) => {
    const input = inputOf(root, path);
    await input.scrollIntoViewIfNeeded();
    await input.click();
};

// 1. B follows A. The avatar is a button with a name and a pressed state; the indicator names A.
check((await avatarOfA().getAttribute('aria-label'))?.startsWith('Follow '), 'A\'s avatar is a button "Follow …"');
await avatarOfA().click();
check((await following())?.startsWith('You follow '), `B sees the indicator ("${await following()}")`);
check((await avatarOfA().getAttribute('aria-pressed')) === 'true', 'A\'s avatar is pressed');
check(await b.getByRole('button', { name: 'Stop following' }).isVisible(), 'the indicator has a stop button');

// 2. A goes to a field on the "Content" tab: B's page shows it.
await b.evaluate(() => document.querySelector('#content-main')?.scrollTo?.(0, 0) ?? window.scrollTo(0, 0));
await focusOnA(['fields', 'subtitle']);
check(await inViewOnB(['fields', 'subtitle']), 'B\'s page shows A\'s field on the first tab');

// 3. A goes to the "More fields" tab: B's page opens it and shows A's field.
await a.getByRole('tab', { name: 'More fields' }).click();
await focusOnA(['fields', 'email']);
check(await until(b, () => document.querySelector('[role="tab"][aria-selected="true"]')?.textContent?.includes('More fields'), null, 10000), 'B\'s page opens the "More fields" tab');
check(await inViewOnB(['fields', 'email']), 'B\'s page shows A\'s field on the second tab');

// 4. A opens a card in a slideout and types its title: B's page opens the same slideout.
const cardId = await a.evaluate(() => {
    const owners = [window.CraftMultiplayer.session.context.elementId, window.CraftMultiplayer.session.context.canonicalId].filter(Boolean).map(String);
    return [...document.querySelectorAll(`[data-ui-control-path='["fields","cards"]'] [data-id][data-owner-id]`)].find((el) => owners.includes(el.dataset.ownerId))?.dataset.id ?? null;
});
check(!!cardId, `the entry has a card (${cardId})`);
if (cardId) {
    const card = a.locator(`[data-ui-control-path='["fields","cards"]'] [data-id="${cardId}"]`).first();
    await card.scrollIntoViewIfNeeded();
    await card.dblclick();
    const panel = a.locator('.slideout-panel').last();
    await panel.locator('form.slideout-screen').waitFor({ timeout: 10000 });
    await until(a, (scope) => window.CraftMultiplayer.status().slideouts.some((s) => s.scope === scope), `element:${cardId}`, 10000);
    await panel.locator(`[data-ui-control-path='["title"]'] input`).click();
    check(await until(b, (scope) => window.CraftMultiplayer.status()?.slideouts.some((s) => s.scope === scope), `element:${cardId}`, 15000), 'B\'s page opens the slideout of the card');
    check(await inViewOnB(['title'], true), 'B\'s page shows A\'s field in the slideout');
}
check((await following()) !== null, 'B still follows A');

// 5. A scroll on B's page ends follow mode.
await b.mouse.move(400, 400);
await b.mouse.wheel(0, 300);
check(await stopped(), 'a scroll ends follow mode');
check((await avatarOfA().getAttribute('aria-pressed')) === 'false', 'A\'s avatar is not pressed any more');

// 6. Escape, and a second click on the avatar, end it too.
await b.keyboard.press('Escape');
await avatarOfA().click();
check((await following()) !== null, 'B follows A again');
await b.keyboard.press('Escape');
check(await stopped(), 'Escape ends follow mode');
await avatarOfA().click();
await avatarOfA().click();
check(await stopped(), 'a second click on the avatar ends follow mode');

// 7. When A leaves the room, follow mode stops with a notice.
await avatarOfA().click();
a.on('dialog', (dialog) => dialog.accept().catch(() => {}));
await a.goto(`${new URL(a.url()).origin}/admin/dashboard`);
check(await stopped(20000), 'follow mode stops when A leaves');
check(await noticeMatches(b, /left the room\. Follow mode stopped\./, 5000), 'B gets a notice that A left');

await browser.close();
finish();
