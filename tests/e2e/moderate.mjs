// End-to-end test: a moderator removes a member, then ends the live session for everyone,
// from the presence bar and from the Live sessions utility.
//
//   CRAFT_PASSWORD=… ENTRY_PATH=… RESTORE='<shell command>' node tests/e2e/moderate.mjs
//
// A (admin: the moderator), B and E (an editor with the co-edit permission, without the moderate
// permission) co-edit the live entry. B and E type into the subtitle. E's bar menu has no moderator
// actions. A removes E: E stops live editing with a notice that names A and keeps the text, B no longer
// lists E, and E cannot join again after a reload. Then A ends the session from its bar menu: B must stop
// live editing with a notice that names A, and keep the text. B joins again after a reload, and A ends the
// session from the Live sessions utility: B gets the notice again, and the utility no longer lists the
// room. RESTORE gives E the co-edit permission
// (editor-permissions.php). The removal lasts `removalTime` (15 minutes): `tests/run.sh moderate` clears
// the room's revoked list before and after (draft-reset.php LIVE=1).
import { execSync } from 'node:child_process';
import { launch } from './browser.mjs';
import { check, finish, inputOf, noticeMatches, noticeText, open as openAs, ready, required, until, valueIs } from './helpers.mjs';

const { ENTRY_PATH } = required('CRAFT_URL', 'ENTRY_PATH');
const USER_A = process.env.USER_A ?? 'e2e-a';
const USER_B = process.env.USER_B ?? 'e2e-b';
const EDITOR = process.env.EDITOR ?? 'e2e-editor';
if (process.env.RESTORE) execSync(process.env.RESTORE, { stdio: 'ignore' });

const browser = await launch();
const open = (user, name) => openAs(browser, user, name, ENTRY_PATH);
const a = await open(USER_A, 'A');
const b = await open(USER_B, 'B');
const e = await open(EDITOR, 'E');
check((await ready(a)) && (await ready(b)) && (await ready(e)), 'A, B and E join the live entry room');

// B and E type: their own text stays in their forms after the end.
const subtitle = ['fields', 'subtitle'];
await inputOf(b, subtitle).fill('');
await inputOf(b, subtitle).type('typed by B ', { delay: 20 });
check(await valueIs(e, subtitle, 'typed by B ', 10000), `E gets the text of B (E: ${await inputOf(e, subtitle).inputValue()})`);
await inputOf(e, subtitle).click();
await e.keyboard.press('End');
await e.keyboard.type('and E', { delay: 20 });
const text = 'typed by B and E';
check(await valueIs(a, subtitle, text, 10000), `A gets the text of B and E (A: ${await inputOf(a, subtitle).inputValue()} | B: ${await inputOf(b, subtitle).inputValue()} | E: ${await inputOf(e, subtitle).inputValue()})`);

// Only a moderator has the action.
await e.locator('.mp-bar__more').click();
check((await e.locator('.mp-bar__action').count()) === 0, 'E (no moderate permission) has no moderator actions');
await e.keyboard.press('Escape');

const moderator = await a.evaluate(() => window.CraftMultiplayer.session.context.userName);
const [editorId, editorName] = await e.evaluate(() => [String(window.CraftMultiplayer.session.context.userId), window.CraftMultiplayer.session.context.userName]);
// Does the page's session list the user?
const listed = (id) => window.CraftMultiplayer.session?.transport.members().some((m) => String(m.id) === id) ?? false;
const lists = (page, id) => page.evaluate(listed, id);
// A accepts the confirmations. B and E typed and edit alone after the end, so Craft asks "leave with
// unsaved changes?" (beforeunload) at their reloads: they say yes. The login helper's handler would
// dismiss it, and the reload would never end.
for (const page of [a, b, e]) {
    page.removeAllListeners('dialog');
    page.on('dialog', (dialog) => dialog.accept().catch(() => {}));
}

// A removes E, and accepts the confirmation.
await a.locator('.mp-bar__more').click();
await a.getByRole('button', { name: `Remove ${editorName}` }).click();
check(
    await until(e, () => window.CraftMultiplayer.session === null && /removed you from the live session/.test(document.querySelector('.mp-notice')?.textContent ?? ''), null, 15000),
    `E stops live editing with a notice (${await noticeText(e)})`,
);
check((await noticeText(e))?.includes(moderator) ?? false, `E's notice names the moderator (${moderator})`);
check((await inputOf(e, subtitle).inputValue()) === text, 'E keeps the content of the form');
check(await until(b, `!(${listed})(${JSON.stringify(editorId)})`, null, 10000), 'B no longer lists E');

// E cannot join again in the removal time: after a reload, nobody lists E.
await e.reload();
await e.waitForTimeout(8000);
check(!(await lists(a, editorId)) && !(await lists(b, editorId)), 'E cannot join the room again after a reload');

// A ends the session, and accepts the confirmation.
await a.locator('.mp-bar__more').click();
await a.getByRole('button', { name: 'End session for everyone' }).click();

check(
    await until(b, () => window.CraftMultiplayer.session === null && /ended the live session/.test(document.querySelector('.mp-notice')?.textContent ?? ''), null, 15000),
    `B stops live editing with a notice (${await noticeText(b)})`,
);
check((await noticeText(b))?.includes(moderator) ?? false, `B's notice names the moderator (${moderator})`);
check((await inputOf(b, subtitle).inputValue()) === text, 'B keeps the content of the form');
check(await until(a, () => window.CraftMultiplayer.session === null, null, 10000), 'A stops live editing too');

// B joins again after a reload, and A ends the session from the Live sessions utility.
await b.reload();
check(await ready(b), 'B joins the room again after a reload');
const roomName = await b.evaluate(() => window.CraftMultiplayer.session.context.room);
const utility = await openAs(browser, USER_A, 'A (utility)', `/${ENTRY_PATH.split('/')[1]}/utilities/multiplayer-live-sessions`);
const row = utility.locator(`tr[data-room="${roomName}"]`);
check(await row.waitFor({ timeout: 10000 }).then(() => true, () => false), 'the utility lists the room');
// login() dismisses dialogs: accept the confirmation instead.
utility.removeAllListeners('dialog');
utility.on('dialog', (dialog) => dialog.accept());
await Promise.all([utility.waitForNavigation(), row.getByRole('button', { name: 'End session' }).click()]);
check(
    (await noticeMatches(b, /ended the live session/, 15000)) && (await until(b, () => window.CraftMultiplayer.session === null)),
    `B stops live editing with a notice after the end in the utility (${await noticeText(b)})`,
);
check((await row.count()) === 0, 'the utility no longer lists the room');

await browser.close();
finish();
