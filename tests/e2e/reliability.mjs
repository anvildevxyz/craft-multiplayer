// End-to-end test: lost messages are repaired.
//
//   CRAFT_PASSWORD=… ENTRY_PATH=… node tests/e2e/reliability.mjs
//
// B's network loses messages from A on purpose (lossyNetwork: Playwright routes the WebSocket or the relay):
// 1. A's one update before a pause. A's beat tells B the update number, and B pulls it (≤ ~10 s).
// 2. One part of a large update from A. B asks A for the missing part (need).
// 3. A change just before A leaves the page reaches B.
// 4. HTTP relay: A joins again with late answers, and does not put the content in twice.
// 4b. HTTP relay: a second tab of B joins while B's first tab is hidden and slow. It waits for the first
//    tab's answer and joins its room: it does not fill the room, and no tab leaves the room.
// 4c. WebSocket: a second tab of B joins while the messages of B's first tab are 4 s late (a slow connection,
//    a full outbox). The tabs find each other in the browser (BroadcastChannel): the second tab waits for the
//    first tab's answer and joins its room. It does not fill the room, and no tab leaves the room.
// 5. A is offline while B fills the empty room again: A does not merge when it comes back.
import { launch } from './browser.mjs';
import { check, editorData, finish, inputOf, login, lossyNetwork, noticeText, open as openAs, openTab, ready, required, until, valueIs, withEditor } from './helpers.mjs';

const { ENTRY_PATH } = required('CRAFT_URL', 'ENTRY_PATH');
const USER_A = process.env.USER_A ?? 'e2e-a';
const USER_B = process.env.USER_B ?? 'e2e-b';
const valueOf = (page, path) => inputOf(page, path).inputValue();

const browser = await launch();
// DEBUG=1: the transport's handshake log of both pages.
// before(page) runs after the login and before the page opens the room (lossyNetwork).
const open = (user, name, before) => openAs(browser, user, name, ENTRY_PATH, before);
const a = await open(USER_A, 'A');
let net;
const b = await open(USER_B, 'B', async (page) => (net = await lossyNetwork(page)));
const [readyA, readyB] = [await ready(a), await ready(b)];
check(readyA && readyB, 'A and B join the room');
// A first edit, so that B knows A's update numbers.
await inputOf(a, ['fields', 'subtitle']).click();
await a.keyboard.type('first', { delay: 20 });
check(await valueIs(b, ['fields', 'subtitle'], 'first'), 'B gets A\'s first edit');
await b.waitForTimeout(1000);

// 1. B loses A's next update; A then pauses.
// B loses all of A's updates for a moment; after that, A sends nothing that could show B the gap.
net.drop('upd', 1000);
await inputOf(a, ['fields', 'subtitle']).fill('first lost');
await b.waitForTimeout(1500);
net.stop();
check((await valueOf(b, ['fields', 'subtitle'])) === 'first', `B lost the update (shows "${await valueOf(b, ['fields', 'subtitle'])}")`);
const t1 = Date.now();
const repaired = await valueIs(b, ['fields', 'subtitle'], 'first lost', 15000);
check(repaired, `B gets the lost update without a new edit from A (${Date.now() - t1} ms; "${await valueOf(b, ['fields', 'subtitle'])}")`);

// 2. B loses part 1 of a large update from A.
net.drop('upd', 1, 1);
const big = 'Large paste. '.repeat(1500);
await withEditor(a, (editor, text) => editor.model.change((writer) => writer.insertText(text, writer.createPositionAt(editor.model.document.getRoot().getChild(0), 'end'))), big);
const t2 = Date.now();
check(await until(b, (n) => {
    const e = [...window.CraftMultiplayer.session.bindings.values()].find((x) => x.field === 'fields.richBody').editor;
    return (e.getData().match(/Large paste\./g) ?? []).length === n;
}, 1500, 20000), `B gets the large update with its lost part (${Date.now() - t2} ms)`);
check((await editorData(a)) === (await editorData(b)), 'A and B show the same body');

// 3. A changes a field and leaves the page at once.
// The page's exit sends the change: the form check on pagehide, then the transport's last batch.
const lastWords = `typed before leaving ${Date.now()}`;
// Craft asks "leave with unsaved changes?" (beforeunload): the user says yes. The login helper's
// handler would dismiss it, and A would stay on the page.
a.removeAllListeners('dialog');
a.on('dialog', (dialog) => dialog.accept().catch(() => {}));
await inputOf(a, ['fields', 'subtitle']).fill(lastWords);
await a.goto(`${new URL(a.url()).origin}/admin/dashboard`);
const t3 = Date.now();
const arrived = await until(b, (text) => document.querySelector(`[data-ui-control-path='["fields","subtitle"]'] input`)?.value === text, lastWords, 10000);
check(arrived, `B gets the change that A made just before leaving the page (${Date.now() - t3} ms; "${await valueOf(b, ['fields', 'subtitle'])}")`);

// 4. A joins again, and B's answer is late (a slow host). A must wait for it: when A fills the room
// from its own page, the rich text is there twice. HTTP relay only: the delay holds A's sync answers.
if ((await b.evaluate(() => window.CraftMultiplayer.status().transport)) === 'http') {
    const bodyBefore = await editorData(b);
    const a2 = await login(browser, USER_A);
    let holdUntil = 0;
    await a2.route('**/multiplayer/relay/sync**', async (route) => {
        const wait = holdUntil - Date.now();
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(wait, 2500)));
        await route.continue();
    });
    holdUntil = Date.now() + 6000;
    await a2.goto(`${new URL(a2.url()).origin}${ENTRY_PATH}`);
    check(await ready(a2), 'A joins again with late answers');
    await a2.waitForTimeout(2000);
    const [bodyA2, bodyB] = [await editorData(a2), await editorData(b)];
    check(bodyB === bodyBefore, `B's body is unchanged after A joins with late answers (${bodyB.length} / ${bodyBefore.length} characters)`);
    check(bodyA2 === bodyB, `A shows B's body (${bodyA2.length} / ${bodyB.length} characters)`);
    console.log(`  A's join: seed ${await a2.evaluate(() => window.CraftMultiplayer.status().seed)}`);
    await a2.context().close();

    // 4b. B is alone in the room. Its tab is hidden: the relay channel polls every 3 s then (a fake
    // `document.hidden`, as in idle.mjs). Each of its relay requests also waits 1.5 s, as on a slow host,
    // so its answer to a new member always takes more than 1.5 s, the time after which a page in an
    // empty room fills the room. B2 is a second tab of B's user: the member list does not show B to it.
        const setHidden = (page, hidden) =>
        page.evaluate((value) => {
            Object.defineProperty(document, 'hidden', { configurable: true, get: () => value });
            Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (value ? 'hidden' : 'visible') });
            document.dispatchEvent(new Event('visibilitychange'));
        }, hidden);
    const slowRelay = async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        // The handler of lossyNetwork() runs after this one.
        await route.fallback();
    };
    // A's connections of the checks before can stay for 20 s (the relay's timeout). With another user
    // in its member list, the second tab would wait 12 s in any case.
    check(await until(b, () => window.CraftMultiplayer.status().members.length === 1, null, 30000), 'B is alone in the room');
    const bodyAlone = await editorData(b);
    await b.route('**/multiplayer/relay/sync**', slowRelay);
    await setHidden(b, true);
    // B's polls are slow now: its last fast request is over.
    await b.waitForTimeout(4000);
    const t4 = Date.now();
    const b2 = await openTab(b, 'B2', ENTRY_PATH);
    check(await ready(b2, 30000), `B's second tab joins while the first tab is hidden and slow (${Date.now() - t4} ms)`);
    const s2 = await b2.evaluate(() => window.CraftMultiplayer.status());
    check(s2?.seed === false, `The second tab waits for the first tab's answer and does not fill the room (seed ${s2?.seed})`);
    await b2.waitForTimeout(2000);
    const [bodyFirst, bodySecond] = [await editorData(b), await editorData(b2)];
    check(bodyFirst === bodyAlone, `The first tab's body is unchanged (${bodyFirst.length} / ${bodyAlone.length} characters)`);
    check(bodySecond === bodyFirst, `The second tab shows the first tab's body once (${bodySecond.length} / ${bodyFirst.length} characters)`);
    await b.unroute('**/multiplayer/relay/sync**', slowRelay);
    await setHidden(b, false);
    // The two tabs are in one room: an edit goes each way, and no tab left the room (the room ID check).
    await inputOf(b2, ['fields', 'subtitle']).fill('from the second tab');
    check(await valueIs(b, ['fields', 'subtitle'], 'from the second tab', 15000), `The first tab gets the second tab's edit ("${await valueOf(b, ['fields', 'subtitle'])}")`);
    await inputOf(b, ['fields', 'subtitle']).fill('from the first tab');
    check(await valueIs(b2, ['fields', 'subtitle'], 'from the first tab', 15000), `The second tab gets the first tab's edit ("${await valueOf(b2, ['fields', 'subtitle'])}")`);
    const inRoom = (page) => page.evaluate(() => window.CraftMultiplayer.status()?.ready === true);
    check((await inRoom(b)) && (await inRoom(b2)), 'Both tabs stay in the room');
    const notices = [await noticeText(b), await noticeText(b2)];
    check(notices.every((text) => !/live session started again/i.test(text ?? '')), `No tab gets the notice of a session that started again (${JSON.stringify(notices)})`);
    await b2.close();
} else {
    // 4c. C is a page of B's user, alone in the room. The presence channel does not show C to a second
    // tab of that user. Each WebSocket frame from C to the server is 4 s late: C's answer to a new member
    // takes more than 1.5 s, the time after which a page in an empty room fills the room. The frames to C
    // are not late. The frames from C wait in a queue, so their order stays when the delay changes.
    await b.context().close();
    let late = 0;
    const c = await open(USER_B, 'C', (page) =>
        page.routeWebSocket(/./, (ws) => {
            const server = ws.connectToServer();
            const pass = (frame) => {
                try {
                    server.send(frame);
                } catch {
                    // The socket closed while the frame waited.
                }
            };
            const queue = [];
            let timer = null;
            const drain = () => {
                timer = null;
                while (queue.length && queue[0].due <= Date.now()) pass(queue.shift().frame);
                if (queue.length) timer = setTimeout(drain, queue[0].due - Date.now());
            };
            ws.onMessage((frame) => {
                queue.push({ frame, due: Math.max(queue.at(-1)?.due ?? 0, Date.now() + late) });
                if (!timer) drain();
            });
        }));
    check(await ready(c), 'B opens the entry again (page C)');
    check(await until(c, () => window.CraftMultiplayer.status().members.length === 1, null, 30000), 'C is alone in the room');
    const bodyAlone = await editorData(c);
    late = 4000;
    const t4 = Date.now();
    const c2 = await openTab(c, 'C2', ENTRY_PATH);
    check(await ready(c2, 30000), `A second tab joins while the first tab's messages are 4 s late (${Date.now() - t4} ms)`);
    const s2 = await c2.evaluate(() => window.CraftMultiplayer.status());
    check(s2?.transport === 'echo', `The second tab is on the WebSocket (${s2?.transport})`);
    check(s2?.seed === false, `The second tab waits for the first tab's answer and does not fill the room (seed ${s2?.seed})`);
    check(Date.now() - t4 >= 4000, `The second tab was ready only after the late answer (${Date.now() - t4} ms)`);
    late = 0;
    // The frames of the first tab that still wait arrive in the next 4 s.
    await c2.waitForTimeout(6000);
    const [bodyFirst, bodySecond] = [await editorData(c), await editorData(c2)];
    check(bodyFirst === bodyAlone, `The first tab's body is unchanged (${bodyFirst.length} / ${bodyAlone.length} characters)`);
    check(bodySecond === bodyFirst, `The second tab shows the first tab's body once (${bodySecond.length} / ${bodyFirst.length} characters)`);
    // The two tabs are in one room: an edit goes each way, and no tab left the room (the room ID check).
    await inputOf(c2, ['fields', 'subtitle']).fill('from the second tab');
    check(await valueIs(c, ['fields', 'subtitle'], 'from the second tab', 15000), `The first tab gets the second tab's edit ("${await valueOf(c, ['fields', 'subtitle'])}")`);
    await inputOf(c, ['fields', 'subtitle']).fill('from the first tab');
    check(await valueIs(c2, ['fields', 'subtitle'], 'from the first tab', 15000), `The second tab gets the first tab's edit ("${await valueOf(c2, ['fields', 'subtitle'])}")`);
    const inRoom = (page) => page.evaluate(() => window.CraftMultiplayer.status()?.ready === true);
    check((await inRoom(c)) && (await inRoom(c2)), 'Both tabs stay in the room');
    const notices = [await noticeText(c), await noticeText(c2)];
    check(notices.every((text) => !/live session started again/i.test(text ?? '')), `No tab gets the notice of a session that started again (${JSON.stringify(notices)})`);
    await c.context().close();
}

// 5. A page that comes back to a room that was filled again. A is alone and ready, and its
// network stops. B finds no member and fills the room from its form. A's network comes back: A must not
// merge its document with the room (the content would be there twice). A leaves the room with a notice.
// B's context is closed already after part 4c.
for (const page of [a, b]) await page.context().close().catch(() => {});
const a5 = await open(USER_A, 'A5');
// The members of the checks before can still be in the room for some seconds (the relay's timeout).
await a5.waitForTimeout(25000);
check(await ready(a5), 'A is in the room again, alone');
await a5.context().setOffline(true);
// The relay drops A's connection after 20 s; on the WebSocket, B waits 12 s for a member that is silent.
await a5.waitForTimeout(25000);
const b5 = await open(USER_B, 'B5');
check(await ready(b5, 30000), 'B joins while A is offline');
const bodyB5 = await editorData(b5);
if (await b5.evaluate(() => window.CraftMultiplayer.status().seed)) {
    await a5.context().setOffline(false);
    const left = await until(a5, () => window.CraftMultiplayer.status() === null && /live session started again/i.test(document.querySelector('.mp-notice')?.textContent ?? ''), null, 40000);
    check(left, 'A leaves the room that B filled again, with the notice of a session that started again');
    await b5.waitForTimeout(3000);
    const after = await editorData(b5);
    check(after === bodyB5, `B's body is unchanged after A came back (${after.length} / ${bodyB5.length} characters)`);
    check(await b5.evaluate(() => window.CraftMultiplayer.status()?.ready === true), 'B stays in the room');
} else {
    console.log('  skipped: A answered B, so B did not fill the room again (the offline mode did not stop A\'s connection)');
}

await browser.close();
finish();
