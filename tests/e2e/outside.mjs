// End-to-end test: a change from outside the room reaches the room, and the room's autosave does not
// overwrite it.
//
//   CRAFT_PASSWORD=… ENTRY_PATH=… DRAFT_PATH=… OUTSIDE_LIVE='<command>' OUTSIDE_DRAFT='<command>'
//   LIVE_STATE='<command>' LIVE_STATE_B='<command>' DRAFT_STATE='<command>' NATIVE_STATE='<command>'
//   NATIVE_STATE_A='<command>' node tests/e2e/outside.mjs
//
// 1. Live entry: A and B co-edit; B changes the summary. A console save changes the subtitle and the body.
//    A and B get a notice, the fields show the stored values, B's summary stays, and A's autosave stores
//    the console's subtitle with B's summary.
// 2. Shared draft: the same, with a console save of the draft.
// 3. Native fields of the live entry: a console save changes the slug, the post date and the author. A
//    and B get a notice that names them, the sidebar shows the stored values, and A's "Save" keeps them.
// 4. A member's save from another page: A has a page in the room, and saves the same entry from a
//    slideout of the entry index in a second tab. The room gets the outside notice (not "saved the
//    entry") and the stored values, and B's autosave keeps them.
import { launch } from './browser.mjs';
import { check, editorData, finish, fixture, inputOf, open as openAs, openTab, ready, required, saveButton, until, valueIs, withEditor } from './helpers.mjs';

const USER_A = process.env.USER_A ?? 'e2e-a';
const USER_B = process.env.USER_B ?? 'e2e-b';
const SLOW = Number(process.env.SLOW || 1);
const { ENTRY_PATH, DRAFT_PATH, OUTSIDE_LIVE, OUTSIDE_DRAFT, LIVE_STATE, LIVE_STATE_B, DRAFT_STATE, NATIVE_STATE, NATIVE_STATE_A } = required(
    'CRAFT_URL', 'ENTRY_PATH', 'DRAFT_PATH', 'OUTSIDE_LIVE', 'OUTSIDE_DRAFT', 'LIVE_STATE', 'LIVE_STATE_B', 'DRAFT_STATE', 'NATIVE_STATE', 'NATIVE_STATE_A',
);

const browser = await launch();
// The fixture gets the change as base64 JSON in its {change} placeholder.
const change = (values) => ({ change: Buffer.from(JSON.stringify(values)).toString('base64') });
const noticeText = (page) => page.evaluate(() => document.querySelector('.mp-notice')?.textContent ?? '');
const appendToBody = (page, text) =>
    withEditor(page, (editor, text) => editor.model.change((w) => w.insertText(text, w.createPositionAt(editor.model.document.getRoot().getChild(0), 'end'))), text);

async function scenario(name, path, outside, state) {
    const a = await openAs(browser, USER_A, `A ${name}`, path);
    const b = await openAs(browser, USER_B, `B ${name}`, path);
    check((await ready(a)) && (await ready(b)), `${name}: A and B join the room`);

    await inputOf(b, ['fields', 'summary']).fill(`Room summary (${name})`);
    await appendToBody(b, ' [room edit]');
    check(await valueIs(a, ['fields', 'summary'], `Room summary (${name})`, 10000), `${name}: A gets B's summary`);
    await a.waitForTimeout(1500);

    const subtitle = `Outside subtitle (${name} ${Date.now()})`;
    const body = `<p>Outside body (${name}).</p>`;
    const result = fixture(outside, change({ subtitle, richBody: body }));
    check(result === 'saved', `${name}: the console saves the change (${JSON.stringify(result)})`);

    for (const [page, who] of [[a, 'A'], [b, 'B']]) {
        check(await until(page, () => /outside the live session/.test(document.querySelector('.mp-notice')?.textContent ?? ''), null, 10000), `${name}: ${who} gets a notice ("${await noticeText(page)}")`);
        check(await valueIs(page, ['fields', 'subtitle'], subtitle, 10000), `${name}: ${who}'s subtitle shows the stored value`);
        check(await until(page, (text) => {
            const binding = [...window.CraftMultiplayer.session.bindings.values()].find((x) => x.field === 'fields.richBody');
            return binding?.editor.getData().includes(text);
        }, 'Outside body', 10000), `${name}: ${who}'s body shows the stored value (${(await editorData(page)).slice(0, 80)})`);
        check(await valueIs(page, ['fields', 'summary'], `Room summary (${name})`, 2000), `${name}: ${who} keeps B's summary`);
    }
    check((await editorData(a)) === (await editorData(b)), `${name}: A and B show the same body`);

    // The members' autosave stores the merged values: the console's subtitle and B's summary.
    const stored = await (async () => {
        const deadline = Date.now() + 20000 * SLOW;
        let last = null;
        while (Date.now() < deadline) {
            last = fixture(state);
            if (last?.subtitle === subtitle && last?.summary === `Room summary (${name})`) return last;
            await a.waitForTimeout(1000);
        }
        return last;
    })();
    check(stored?.subtitle === subtitle && stored?.summary === `Room summary (${name})`, `${name}: the autosave keeps the console's subtitle and B's summary (${JSON.stringify({ subtitle: stored?.subtitle, summary: stored?.summary })})`);

    await a.context().close();
    await b.context().close();
}

/** Runs a fixture again and again until its result passes the test, and returns the last result. */
async function storedWhen(page, command, test) {
    const deadline = Date.now() + 20000 * SLOW;
    let last = null;
    while (Date.now() < deadline) {
        last = fixture(command);
        if (test(last)) break;
        await page.waitForTimeout(1000);
    }
    return last;
}

/** The value of a form path, as the form binding reads it. */
const formValue = (page, path) => page.evaluate((p) => window.CraftMultiplayer.session?.form.read(p)?.value ?? null, path);
/** Waits until the form value of a path, as JSON, is `json`. `pick`: a key of the value, or null for the whole value. */
const formValueIs = (page, path, json, pick = null, timeout = 10000) =>
    until(page, ([p, expected, key]) => {
        const value = window.CraftMultiplayer.session?.form.read(p)?.value ?? null;
        const part = key === null ? value : value?.[key];
        // An element select gives its IDs as numbers or as strings.
        return JSON.stringify(Array.isArray(part) ? part.map(Number) : part) === expected;
    }, [path, json, pick], timeout);

/**
 * 3. An outside save of the native fields of the live entry: the slug, the post date and the author.
 * The form of an entry type can lack one of these controls (no Slug field, an edition without authors):
 * the checks of that field are left out, and the output says so.
 */
async function nativeFields() {
    const name = 'native fields';
    const a = await openAs(browser, USER_A, `A ${name}`, ENTRY_PATH);
    const b = await openAs(browser, USER_B, `B ${name}`, ENTRY_PATH);
    check((await ready(a)) && (await ready(b)), `${name}: A and B join the room`);
    const before = fixture(NATIVE_STATE);
    try {
        // The sidebar controls that the form has.
        const has = Object.fromEntries(await Promise.all(['slug', 'postDate', 'authorIds'].map(async (field) => [field, await a.evaluate((f) => Boolean(window.CraftMultiplayer.session.form.control([f])), field)])));
        for (const [field, there] of Object.entries(has)) if (!there) console.log(`  skipped: the form has no control for ${field}`);
        check(has.slug || has.postDate || has.authorIds, `${name}: the form has a native field of the sidebar (${JSON.stringify(has)})`);

        // B edits a field: each member then has a provisional draft, and the room has a value that the outside save does not change.
        await inputOf(b, ['fields', 'summary']).fill(`Room summary (${name})`);
        check(await valueIs(a, ['fields', 'summary'], `Room summary (${name})`, 10000), `${name}: A gets B's summary`);
        await a.waitForTimeout(1500);

        // The console saves a new slug, a post date in the past and B as the only author.
        const slug = `outside-slug-${Date.now()}`;
        const idB = await b.evaluate(() => Number(window.CraftMultiplayer.session.context.userId));
        const result = fixture(OUTSIDE_LIVE, change({ slug, postDate: '2020-02-03 12:00', authorIds: [idB] }));
        check(result === 'saved', `${name}: the console saves the change (${JSON.stringify(result)})`);

        for (const [page, who] of [[a, 'A'], [b, 'B']]) {
            check(await until(page, () => /outside the live session\. The fields now show the stored values/.test(document.querySelector('.mp-notice')?.textContent ?? ''), null, 10000), `${name}: ${who} gets a notice that names the fields ("${await noticeText(page)}")`);
            if (has.slug) check(await formValueIs(page, ['slug'], JSON.stringify(slug)), `${name}: ${who}'s slug shows the stored value (${JSON.stringify(await formValue(page, ['slug']))})`);
            if (has.postDate) check(await formValueIs(page, ['postDate'], JSON.stringify('2020-02-03'), 'date'), `${name}: ${who}'s post date shows the stored value (${JSON.stringify(await formValue(page, ['postDate']))})`);
            if (has.authorIds) check(await formValueIs(page, ['authorIds'], JSON.stringify([idB])), `${name}: ${who}'s author shows the stored value (${JSON.stringify(await formValue(page, ['authorIds']))})`);
            check(await valueIs(page, ['fields', 'summary'], `Room summary (${name})`, 2000), `${name}: ${who} keeps B's summary`);
        }
        // Only a browser shows this: the Slug input and the date input of the page have the stored values too (not only the form's value tree).
        if (has.slug) check(await valueIs(b, ['slug'], slug, 5000), `${name}: B's Slug input shows the stored slug`);

        const kept = (state) => (!has.slug || state?.slug === slug) && (!has.postDate || String(state?.postDate).startsWith('2020-02-03')) && (!has.authorIds || JSON.stringify(state?.authorIds) === JSON.stringify([idB]));
        // A's autosave stores the room's values in A's provisional draft: the stored native fields, not the old ones.
        const draft = await storedWhen(a, NATIVE_STATE_A, (state) => state?.provisional && kept(state) && state.summary === `Room summary (${name})`);
        check(draft?.provisional && kept(draft) && draft.summary === `Room summary (${name})`, `${name}: A's autosave keeps the stored native fields and B's summary (${JSON.stringify(draft)})`);

        // The next save keeps them: A clicks "Save" on the page in the room.
        await saveButton(a).dispatchEvent('click');
        const saved = await storedWhen(a, NATIVE_STATE, (state) => state?.summary === `Room summary (${name})`);
        check(saved?.summary === `Room summary (${name})` && kept(saved), `${name}: A's "Save" keeps the stored native fields (${JSON.stringify(saved)})`);
    } finally {
        // The entry gets its slug, post date and authors again (the reset of the suite does not set the date and the authors).
        const restored = fixture(OUTSIDE_LIVE, change({ slug: before.slug, authorIds: before.authorIds, ...(before.postDateIso ? { postDate: before.postDateIso } : {}) }));
        check(restored === 'saved', `${name}: the entry has its native fields again (${JSON.stringify(restored)})`);
        await a.context().close();
        await b.context().close();
    }
}

/**
 * 4. A member with a page in the room saves the same entry from a slideout on another page. The save
 * request of a slideout does not name the room (only the page in the room marks its own save), so the
 * server sends `outside`, not `saved`: the members load the stored values.
 */
async function slideoutOnAnotherPage() {
    const name = 'slideout on another page';
    const entryId = Number(ENTRY_PATH.match(/\/(\d+)-[^/]*$/)?.[1]);
    const a = await openAs(browser, USER_A, `A ${name}`, ENTRY_PATH);
    const b = await openAs(browser, USER_B, `B ${name}`, ENTRY_PATH);
    check((await ready(a)) && (await ready(b)) && entryId > 0, `${name}: A and B join the room of entry ${entryId}`);

    // B edits the summary. The autosaves give A and B a provisional draft with the room's state.
    await inputOf(b, ['fields', 'summary']).fill(`Room summary (${name})`);
    check(await valueIs(a, ['fields', 'summary'], `Room summary (${name})`, 10000), `${name}: A gets B's summary`);
    await a.waitForTimeout(3000 * SLOW);

    // B records each notice from now on: a notice can go before the checks read it.
    await b.evaluate(() => {
        window.__mpNotices = [];
        new MutationObserver(() => {
            for (const notice of document.querySelectorAll('.mp-notice')) if (!window.__mpNotices.includes(notice.textContent)) window.__mpNotices.push(notice.textContent);
        }).observe(document.body, { childList: true, subtree: true, characterData: true });
    });

    // A opens the entry index in a second tab (the first tab stays in the room), and opens the entry in a
    // slideout: a double-click on its row, not on a link in it.
    const index = await openTab(a, `A index ${name}`, ENTRY_PATH.replace(/\/[^/]+$/, ''));
    const row = index.locator(`[data-index-id="${entryId}"]`).first();
    await row.waitFor({ timeout: 15000 });
    const cell = (await row.locator('td').count()) ? row.locator('td').last() : row;
    await cell.dblclick();
    const panel = index.locator('.slideout-panel').last();
    const opened = await panel.locator('form.slideout-screen').waitFor({ timeout: 10000 }).then(() => true).catch(() => false);
    check(opened, `${name}: the double-click on the row of the entry index opens the entry in a slideout`);
    check((await a.evaluate(() => window.CraftMultiplayer.status()?.ready)) === true, `${name}: A's first tab is still in the room`);

    if (opened) {
        // A changes the subtitle in the slideout and saves there.
        const subtitle = `Slideout subtitle (${Date.now()})`;
        await panel.locator(`[data-ui-control-path='["fields","subtitle"]'] input`).first().fill(subtitle);
        // The save request of the slideout: it must not have the header of the room.
        const request = index.waitForRequest((r) => r.method() === 'POST' && /actions\/elements\/(save|apply-draft)(\?|$)/.test(decodeURIComponent(r.url())), { timeout: 15000 }).catch(() => null);
        await panel.locator('craft-button[type=submit]').first().click();
        const save = await request;
        check(save !== null && save.headers()['x-multiplayer-room'] === undefined, `${name}: the slideout's save has no room header (${save ? decodeURIComponent(save.url()).replace(/^.*actions\//, '') : 'no save request'}: ${save?.headers()['x-multiplayer-room'] ?? 'none'})`);
        await index.locator('.slideout-panel').waitFor({ state: 'detached', timeout: 10000 }).catch(() => {});

        // The room gets the outside notice with A's name, and the stored subtitle. It gets no "saved the entry" notice.
        for (const [page, who] of [[b, 'B'], [a, 'A']]) {
            check(await until(page, () => /outside the live session/.test(document.querySelector('.mp-notice')?.textContent ?? ''), null, 10000), `${name}: ${who} gets the outside notice ("${await noticeText(page)}")`);
            check(await valueIs(page, ['fields', 'subtitle'], subtitle, 10000), `${name}: ${who}'s subtitle shows the stored value`);
            check(await valueIs(page, ['fields', 'summary'], `Room summary (${name})`, 2000), `${name}: ${who} keeps B's summary`);
        }
        const notices = await b.evaluate(() => window.__mpNotices ?? []);
        check(notices.some((text) => text.includes(USER_A) && /outside the live session/.test(text)), `${name}: B's notice names A: ${JSON.stringify(notices)}`);
        check(!notices.some((text) => /saved the entry/.test(text)), `${name}: B gets no "saved the entry" notice`);

        // B's autosave stores the room's values: the slideout's subtitle and B's summary.
        const stored = await storedWhen(b, LIVE_STATE_B, (state) => state?.subtitle === subtitle && state?.summary === `Room summary (${name})`);
        check(stored?.subtitle === subtitle && stored?.summary === `Room summary (${name})`, `${name}: B's autosave keeps the slideout's subtitle and B's summary (${JSON.stringify({ subtitle: stored?.subtitle, summary: stored?.summary })})`);
    }

    await a.context().close();
    await b.context().close();
}

await scenario('live entry', ENTRY_PATH, OUTSIDE_LIVE, LIVE_STATE);
await scenario('shared draft', DRAFT_PATH, OUTSIDE_DRAFT, DRAFT_STATE);
await nativeFields();
await slideoutOnAnotherPage();

await browser.close();
finish();
