// Load test: many members in one room, on a large body.
//
//   CRAFT_PASSWORD=… DRAFT_PATH=… MEMBERS=10 USERS=e2e-a,e2e-b,e2e-editor node tests/e2e/load.mjs
//
// The runner first fills the draft's CKEditor body with PARAGRAPHS paragraphs (draft-large.php).
// Then MEMBERS browser tabs join the room one after the other. All members type into their own
// paragraph at the same time (WORDS words each, as people do), and all type into the title too.
// Checks: each member joins in time, all members end with the same content, which has everyone's
// text, within the time limits. It prints the times, so a run also measures.
import { appendFileSync, writeFileSync } from 'node:fs';
import { launch } from './browser.mjs';
import { BASE, check, editorData, finish, login, required, withEditor } from './helpers.mjs';

const { DRAFT_PATH } = required('CRAFT_URL', 'DRAFT_PATH');
const MEMBERS = Number(process.env.MEMBERS ?? 10);
const USERS = (process.env.USERS ?? 'e2e-a,e2e-b,e2e-editor').split(',');
const WORDS = Number(process.env.WORDS ?? 8);
const FIELD = 'fields.richBody';
const JOIN_LIMIT = Number(process.env.JOIN_LIMIT ?? 20000);
const SYNC_LIMIT = Number(process.env.SYNC_LIMIT ?? 15000);

const getData = (page) => editorData(page, FIELD);
const bound = (page, timeout) =>
    page
        .waitForFunction((field) => window.CraftMultiplayer?.status()?.ready && window.CraftMultiplayer.status().fields.some((f) => f.field === field), FIELD, { timeout })
        .then(() => true)
        .catch(() => false);

// DEBUG_LOG=<file>: the transport's handshake log of every member, with times.
const DEBUG_LOG = process.env.DEBUG_LOG;
if (DEBUG_LOG) writeFileSync(DEBUG_LOG, '');
const t00 = Date.now();
const log = (line) => DEBUG_LOG && appendFileSync(DEBUG_LOG, `${String(Date.now() - t00).padStart(7)} ${line}\n`);

const browser = await launch();
const pages = [];
const joinTimes = [];
// One login per user (Craft limits logins per minute); the other tabs of a user use the saved session.
const sessions = new Map();
async function openTab(user) {
    if (!sessions.has(user)) {
        const page = await login(browser, user);
        sessions.set(user, await page.context().storageState());
        return page;
    }
    const context = await browser.newContext({ ignoreHTTPSErrors: true, storageState: sessions.get(user) });
    const page = await context.newPage();
    await page.goto(`${BASE}/admin/dashboard`);
    return page;
}
for (let i = 0; i < MEMBERS; i++) {
    const page = await openTab(USERS[i % USERS.length]);
    if (DEBUG_LOG) {
        await page.evaluate(() => localStorage.setItem('multiplayer:debug', '1'));
        page.on('console', (m) => m.text().startsWith('[multiplayer:debug]') && log(`#${i + 1} ${m.text().slice(20)} ${m.args().length > 1 ? '' : ''}`));
    }
    page.on('console', (m) => {
        if (/\[multiplayer\]/.test(m.text()) && m.type() !== 'debug') console.log(`  [#${i + 1} ${m.type()}] ${m.text().slice(0, 200)}`);
    });
    const start = Date.now();
    log(`#${i + 1} opens the draft`);
    await page.goto(`${new URL(page.url()).origin}${DRAFT_PATH}`);
    const ok = await bound(page, JOIN_LIMIT);
    joinTimes.push(Date.now() - start);
    log(`#${i + 1} ${ok ? 'joined' : 'did not join'} after ${Date.now() - start} ms, client ${await page.evaluate(() => window.CraftMultiplayer?.status()?.clientId ?? null)}`);
    if (!ok) console.log(`  member ${i + 1} did not join in ${JOIN_LIMIT} ms`);
    pages.push(page);
}
const transport = await pages[0].evaluate(() => window.CraftMultiplayer.status().transport);
const blocks = await withEditor(pages[0], (editor) => editor.model.document.getRoot().childCount);
const size = (await getData(pages[0])).length;
console.log(`  ${MEMBERS} members, transport ${transport}, ${blocks} blocks, ${size} characters`);
console.log(`  join times (ms): ${joinTimes.join(' ')}`);
check(joinTimes.every((t) => t < JOIN_LIMIT), `every member joins in less than ${JOIN_LIMIT} ms (slowest ${Math.max(...joinTimes)} ms)`);
const awareOf = await pages[0].evaluate(() => window.CraftMultiplayer.status().others.length);
check(awareOf >= Math.min(MEMBERS - 1, 1), `the first member sees the others' presence (${awareOf} others)`);

// Everyone types into their own paragraph at the same time, word by word through the editor model.
const token = (i) => `[m${i}]`;
const t0 = Date.now();
await Promise.all(
    pages.map(async (page, i) => {
        for (let w = 0; w < WORDS; w++) {
            await withEditor(
                page,
                (editor, { index, text }) => {
                    editor.model.change((writer) => {
                        const root = editor.model.document.getRoot();
                        const block = root.getChild(Math.min(index, root.childCount - 1));
                        writer.insertText(text, writer.createPositionAt(block, 'end'));
                    });
                },
                { index: 2 + i * 3, text: w === 0 ? ` ${token(i)}` : ` w${w}` },
            );
            await page.waitForTimeout(120 + Math.random() * 120);
        }
    }),
);
const typed = Date.now() - t0;

// Wait until every member has every member's text and all are equal.
const expectAll = pages.map((_, i) => token(i));
let synced = false;
const t1 = Date.now();
while (Date.now() - t1 < SYNC_LIMIT) {
    const datas = await Promise.all(pages.map(getData));
    if (datas.every((d) => d === datas[0]) && expectAll.every((t) => datas[0].includes(t))) {
        synced = true;
        break;
    }
    await pages[0].waitForTimeout(250);
}
const syncTime = Date.now() - t1;
console.log(`  typing took ${typed} ms; all equal ${syncTime} ms after the last keystroke`);
check(synced, `all ${MEMBERS} members end with the same body, with everyone's text (in ${syncTime} ms)`);
if (!synced) {
    const datas = await Promise.all(pages.map(getData));
    console.log(`  missing: ${datas.map((d, i) => `#${i + 1}:${expectAll.filter((t) => !d.includes(t)).join(',') || '-'}`).join(' ')}`);
    // The room state of the members that miss most: are they in the room at all?
    for (const [i, page] of pages.entries()) {
        if (expectAll.filter((t) => !datas[i].includes(t)).length < 2) continue;
        const s = await page.evaluate(() => {
            const st = window.CraftMultiplayer.status();
            return { ready: st.ready, seed: st.seed, transport: st.transport, members: st.members.length, waiting: st.waiting.length, bar: document.querySelector('.mp-bar__label')?.textContent };
        });
        console.log(`  member #${i + 1}: ${JSON.stringify(s)}`);
    }
}

// Everyone types one character at the end of the title at the same time.
const titleInput = (page) => page.locator(`[data-ui-control-path='["title"]'] input`).first();
await Promise.all(
    pages.map(async (page, i) => {
        await titleInput(page).click();
        await page.keyboard.press('End');
        await page.keyboard.type(String.fromCharCode(65 + (i % 26)));
    }),
);
let titles = [];
const t2 = Date.now();
while (Date.now() - t2 < SYNC_LIMIT) {
    titles = await Promise.all(pages.map((p) => titleInput(p).inputValue()));
    if (titles.every((t) => t === titles[0]) && pages.every((_, i) => titles[0].includes(String.fromCharCode(65 + (i % 26))))) break;
    await pages[0].waitForTimeout(250);
}
check(titles.every((t) => t === titles[0]), `all members end with the same title (${titles[0]}; ${Date.now() - t2} ms)`);

// The models still match their Yjs documents.
const mismatches = await Promise.all(pages.map((p) => p.evaluate(() => window.CraftMultiplayer.status().fields.reduce((n, f) => n + f.mismatches.length, 0))));
check(mismatches.every((n) => n === 0), `no member has a mismatch between the editor and Yjs (${mismatches.join(' ')})`);

await browser.close();
finish();
