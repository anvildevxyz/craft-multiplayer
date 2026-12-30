// End-to-end test: "Discard changes" in a live entry room.
//
//   CRAFT_PASSWORD=… ENTRY_PATH=… DRAFTS='<shell command that prints the provisional drafts>' node tests/e2e/discard.mjs
//
// A types into the title, a plain text field and the CKEditor body, and adds a Matrix block. B gets it
// all. Then B clicks "Discard". Both pages must show the saved entry again, A gets a notice, and A's
// provisional draft must hold the saved values after its autosave.
import { launch } from './browser.mjs';
import { check, editorData, finish, fixture, inputOf, noticeText, open as openAs, ready, required, t0, until, withEditor } from './helpers.mjs';

const { ENTRY_PATH } = required('CRAFT_URL', 'ENTRY_PATH');
const USER_A = process.env.USER_A ?? 'e2e-a';
const USER_B = process.env.USER_B ?? 'e2e-b';
const MARK = 'unsaved';

const read = (page, path) => page.evaluate((path) => window.CraftMultiplayer.session?.form.read(path) ?? null, path);
const blocks = async (page) => (await read(page, ['fields', 'blocks']))?.value?.sortOrder?.length ?? null;
const state = async (page) => ({
    title: await inputOf(page, ['title']).inputValue(),
    subtitle: await inputOf(page, ['fields', 'subtitle']).inputValue(),
    body: (await editorData(page))?.includes(MARK) ?? null,
    blocks: await blocks(page),
});

const browser = await launch();
const open = (user, name) => openAs(browser, user, name, ENTRY_PATH);
const a = await open(USER_A, 'A');
const b = await open(USER_B, 'B');
check((await ready(a)) && (await ready(b)), 'A and B join the live entry room');
const saved = await state(a);

// A's unsaved changes.
await inputOf(a, ['title']).click();
await a.keyboard.press('End');
await a.keyboard.type(` ${MARK}`, { delay: 20 });
await inputOf(a, ['fields', 'subtitle']).click();
await a.keyboard.type(`subtitle ${MARK}`, { delay: 20 });
await withEditor(a, (editor, mark) => editor.model.change((writer) => writer.insertText(` ${mark}`, writer.createPositionAt(editor.model.document.getRoot().getChild(0), 'end'))), MARK);
await a.getByRole('tab', { name: 'More fields' }).click();
await a.locator(`[data-ui-control-path='${JSON.stringify(['fields', 'blocks'])}']`).locator('craft-button', { hasText: 'New entry' }).last().click();
await a.getByRole('tab', { name: 'Content' }).click().catch(() => {});
const changed = (s) => s.title.includes(MARK) && s.subtitle.includes(MARK) && s.body && s.blocks === saved.blocks + 1;
const waitFor = async (page, test, timeout = 12000) => {
    const end = Date.now() + timeout;
    let s;
    while (Date.now() < end) {
        s = await state(page);
        if (test(s)) return [true, s];
        await page.waitForTimeout(300);
    }
    return [false, s];
};
const [bHas, bState] = await waitFor(b, changed);
check(bHas, `B gets A's unsaved changes (${JSON.stringify(bState)})`);
await a.waitForTimeout(3000); // A's autosave stores them in A's draft.

// B discards.
if (process.env.DEBUG) {
    console.log(`  ${Date.now() - t0} discard click`);
    b.on('request', (r) => r.method() === 'POST' && console.log(`  ${Date.now() - t0} [B] ${r.method()} ${r.url().replace(/^https?:\/\/[^/]+/, '')} ${(r.postData() ?? '').slice(0, 160)}`));
    b.on('response', (r) => r.request().method() === 'POST' && console.log(`  ${Date.now() - t0} [B] ${r.status()} ${r.url().replace(/^https?:\/\/[^/]+/, '')}`));
    console.log(`  B's draft before the discard: ${await b.evaluate(() => JSON.stringify({ url: location.pathname + location.search, status: window.CraftMultiplayer.status()?.room }))}`);
    console.log(`  discard buttons: ${await b.getByRole('button', { name: /discard/i }).count()}`);
}
// The notice hides after 8 s: wait for it from the click on, next to the other checks.
const noticeSeen = until(a, (name) => (document.querySelector('.mp-notice')?.textContent ?? '').includes(`${name} discarded the unsaved changes`), USER_B, 15000);
await b.getByRole('button', { name: /discard/i }).first().click();
const isSaved = (s) => s.title === saved.title && s.subtitle === saved.subtitle && s.body === saved.body && s.blocks === saved.blocks;
const [bBack, bAfter] = await waitFor(b, isSaved);
check(bBack, `B's page shows the saved entry (${JSON.stringify(bAfter)})`);
const [aBack, aAfter] = await waitFor(a, isSaved);
check(aBack, `A's page shows the saved entry too (${JSON.stringify(aAfter)})`);
check(await noticeSeen, 'A gets the notice');
check(!(await noticeText(b))?.includes('discarded'), 'B gets no notice about its own discard');
check(await a.evaluate(() => window.CraftMultiplayer.session !== null) && (await b.evaluate(() => window.CraftMultiplayer.session !== null)), 'A and B keep live editing');

// A's autosave stores the saved values in A's draft (or Craft removed the draft).
if (process.env.DRAFTS) {
    await a.waitForTimeout(5000);
    const drafts = fixture(process.env.DRAFTS);
    const bad = drafts.filter((d) => d.title !== saved.title || (d.subtitle ?? '') !== saved.subtitle || d.bodyHasMark || d.blocks !== saved.blocks);
    check(bad.length === 0, `no provisional draft keeps the discarded changes (${JSON.stringify(drafts)})`);
}

await browser.close();
finish();
