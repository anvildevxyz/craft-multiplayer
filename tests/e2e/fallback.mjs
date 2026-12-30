// End-to-end test: the `auto` transport falls back to the HTTP relay when the WebSocket does not connect,
// and the server bridges the relay page and the WebSocket pages.
//
//   CRAFT_PASSWORD=… ENTRY_PATH=… node tests/e2e/fallback.mjs
//
// A's WebSocket is blocked (blockWebSocket); B is on the WebSocket.
// 1. A falls back, joins B's room, and shows B's content once (A does not fill the room itself).
// 2. Edits go both ways: a text field, and the CKEditor body.
// 3. B sees A in the member list; A's presence bar says that the connection is slower.
// 4. B leaves and comes back while A is there: B finds A through the relay, and does not fill the room.
// Needs the `auto` transport with a WebSocket server; with the relay or `echo` alone, the suite skips.
import { launch } from './browser.mjs';
import { blockWebSocket, check, editorData, finish, inputOf, open as openAs, ready, required, until, valueIs, withEditor } from './helpers.mjs';

const { ENTRY_PATH } = required('CRAFT_URL', 'ENTRY_PATH');
const USER_A = process.env.USER_A ?? 'e2e-a';
const USER_B = process.env.USER_B ?? 'e2e-b';

const browser = await launch();
const open = (user, name, before) => openAs(browser, user, name, ENTRY_PATH, before);
const status = (page) => page.evaluate(() => window.CraftMultiplayer.status());
const memberNames = (page) => page.evaluate(() => window.CraftMultiplayer.status().members.map((m) => m.name));
const appendToBody = (page, text) =>
    withEditor(page, (editor, text) => editor.model.change((w) => w.insertText(text, w.createPositionAt(editor.model.document.getRoot().getChild(0), 'end'))), text);

let b = await open(USER_B, 'B');
check(await ready(b), 'B joins the room on the WebSocket');
const modeB = (await status(b)).transport;
if (modeB !== 'echo' || !(await b.evaluate(() => fetch(new URL('/admin/actions/multiplayer/config', location.href)).then((r) => r.json()).then((c) => Boolean(c.fallback))))) {
    console.log(`  skipped: the transport is "${modeB}" without a fallback (needs \`auto\` with a WebSocket server)`);
    await browser.close();
    finish();
}

// 1. A falls back.
const a = await open(USER_A, 'A', blockWebSocket);
const t0 = Date.now();
const fellBack = await until(a, () => window.CraftMultiplayer?.status()?.fallback === true && window.CraftMultiplayer.status().ready, null, 25000);
const sa = await status(a);
check(fellBack && sa.transport === 'http', `A falls back to the HTTP relay and is ready (${Date.now() - t0} ms; transport ${sa?.transport})`);
check(sa.seed === false, `A joins B's room and does not fill it (seed ${sa.seed})`);
await a.waitForTimeout(1000);
check((await editorData(a)) === (await editorData(b)), 'A shows the same body as B (no doubled content)');

// 2. Edits both ways.
await inputOf(a, ['fields', 'subtitle']).fill('Subtitle from the relay');
check(await valueIs(b, ['fields', 'subtitle'], 'Subtitle from the relay', 10000), 'B gets A\'s text field edit');
await inputOf(b, ['fields', 'summary']).fill('Summary from the WebSocket');
check(await valueIs(a, ['fields', 'summary'], 'Summary from the WebSocket', 10000), 'A gets B\'s text field edit');
await appendToBody(a, ' [from A]');
await appendToBody(b, ' [from B]');
const bodiesMeet = await until(b, () => {
    const data = [...window.CraftMultiplayer.session.bindings.values()].find((x) => x.field === 'fields.richBody')?.editor.getData() ?? '';
    return data.includes('[from A]') && data.includes('[from B]');
}, null, 10000);
await a.waitForTimeout(1500);
check(bodiesMeet && (await editorData(a)) === (await editorData(b)), 'A and B show the same body with both rich text edits');

// 3. Presence.
check(await until(b, (name) => window.CraftMultiplayer.status().members.some((m) => m.name === name), USER_A, 10000), `B lists A as a member (${await memberNames(b)})`);
check(await until(a, () => /Slower connection/.test(document.querySelector('.mp-bar__label')?.textContent ?? ''), null, 5000), `A's presence bar says that the connection is slower ("${await a.evaluate(() => document.querySelector('.mp-bar__label')?.textContent)}")`);

// 4. B comes back while A is there.
const bodyA = await editorData(a);
await b.context().close();
await a.waitForTimeout(2000);
b = await open(USER_B, 'B again');
check(await ready(b, 30000), 'B joins again on the WebSocket');
const sb = await status(b);
check(sb.seed === false, `B finds A through the relay and does not fill the room (seed ${sb.seed})`);
await b.waitForTimeout(1500);
check((await editorData(b)) === bodyA && (await editorData(a)) === bodyA, 'B shows A\'s body once, and A\'s body is unchanged');
await inputOf(b, ['fields', 'subtitle']).fill('Back on the WebSocket');
check(await valueIs(a, ['fields', 'subtitle'], 'Back on the WebSocket', 10000), 'A gets the edit of B, who came back');

await browser.close();
finish();
