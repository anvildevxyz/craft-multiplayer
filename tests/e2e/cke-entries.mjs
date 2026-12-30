// End-to-end test: nested entries inside a CKEditor field, in a live entry or a shared draft.
//
//   tests/run.sh ckentries        (both room kinds)
//   CRAFT_PASSWORD=… KIND=live|draft PAGE_PATH=… STATE='<command>' node tests/e2e/cke-entries.mjs
//
// A adds a nested entry (a Text block) in richBody with the "Add nested content" button. B must see
// the same entry: the same entry ID in the editor. In a live entry, each member autosaves into a
// provisional draft of their own: B's draft must own A's entry, not a copy of it (RichTextEntries).
// B then edits the entry in its slideout, A moves it, A saves (live entry), and B deletes it.
//   STATE  a command that prints tests/fixtures/cke-entries.php: html, owns, texts and entries.

import { launch } from './browser.mjs';
import { check, finish, fixture, open, ready, required, until, withEditor } from './helpers.mjs';

required('CRAFT_URL');
const KIND = process.env.KIND ?? 'live';
const PAGE_PATH = process.env.PAGE_PATH ?? process.env.ENTRY_PATH;
const USER_A = process.env.USER_A ?? 'e2e-a';
const USER_B = process.env.USER_B ?? 'e2e-b';
const SLOW = Number(process.env.SLOW || 1);

if (!process.env.STATE || !PAGE_PATH) {
    console.error('Set STATE and PAGE_PATH (or ENTRY_PATH).');
    process.exit(2);
}

const state = () => fixture(process.env.STATE);
/** Reads the state until pred(state) is true; returns the last state. */
async function stateUntil(pred, ms = 15000) {
    const end = Date.now() + ms * SLOW;
    let s = state();
    while (!pred(s) && Date.now() < end) {
        await new Promise((r) => setTimeout(r, 1000));
        s = state();
    }
    return s;
}
/** The nested entries in the page's richBody model, in order: [{entryId, index}]. */
const widgets = (page) =>
    withEditor(page, (editor) => {
        const out = [];
        const root = editor.model.document.getRoot();
        for (const child of root.getChildren()) if (child.is('element', 'craftEntryModel')) out.push({ entryId: String(child.getAttribute('entryId')), index: child.index, of: root.childCount });
        return out;
    });
const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
const panel = (page) => page.locator('.slideout-panel').last();
// The elements that the room's members autosave into: their provisional drafts, or the shared draft.
const members = (s) => Object.entries(s).filter(([k]) => (KIND === 'live' ? k.startsWith('provisional:') : k === 'draft')).map(([, v]) => v);
/** The nested entries that the members' elements are the primary owners of: a copy shows up here. */
const primaries = (s) => [...new Set(members(s).flatMap((m) => m.primary))].sort();

const browser = await launch();
const a = await open(browser, USER_A, 'A', PAGE_PATH);
const b = await open(browser, USER_B, 'B', PAGE_PATH);
// A selected widget (the nested entry) has no text position: a member's caret there must not break the page.
const pageErrors = [];
for (const [name, page] of [['A', a], ['B', b]]) page.on('pageerror', (e) => pageErrors.push(`${name}: ${e.message}`));
check((await ready(a)) && (await ready(b)), `${KIND}: A and B join the room`);
const room = await a.evaluate(() => window.CraftMultiplayer.status().room);
check(room === (await b.evaluate(() => window.CraftMultiplayer.status().room)), `${KIND}: A and B are in the same room (${room})`);

// A adds a nested entry.
await a.locator('.ck-toolbar').first().getByRole('button', { name: 'Add nested content' }).click();
await a.locator('.ck-dropdown__panel-visible .ck-button', { hasText: 'Text block' }).first().click();
await panel(a).locator('form.slideout-screen').waitFor({ timeout: 10000 });
await panel(a).getByLabel('Block text').first().fill('Nested from A');
await panel(a).locator('craft-button[type=submit]').first().click();
await a.locator('.slideout-panel').waitFor({ state: 'detached', timeout: 10000 }).catch(() => a.keyboard.press('Escape'));
check(await until(a, () => [...window.CraftMultiplayer.session.bindings.values()].find((x) => x.field === 'fields.richBody')?.editor.getData().includes('<craft-entry'), null, 10000), `${KIND}: A's editor has the nested entry`);
const [added] = await widgets(a);
const id = added?.entryId;
check(
    await until(b, (id) => [...window.CraftMultiplayer.session.bindings.values()].find((x) => x.field === 'fields.richBody')?.editor.getData().includes(`data-entry-id="${id}"`), id, 8000 * SLOW),
    `${KIND}: B's editor has the same nested entry (${id})`,
);
check(await until(b, () => !!document.querySelector('.ck-editor__main craft-entry, .ck-editor__main .cke-entry-card, .ck-editor__main [data-entry-id]')), `${KIND}: B sees the entry's card`);

// Both autosaves: every member's element has the entry in its HTML, owns it, and there is no copy.
let s = await stateUntil((s) => members(s).filter((m) => m.html.includes(Number(id))).length >= (KIND === 'live' ? 2 : 1));
const holders = members(s).filter((m) => m.html.length);
check(holders.length >= (KIND === 'live' ? 2 : 1) && holders.every((m) => same(m.html, [Number(id)]) && same(m.owns, [Number(id)])), `${KIND}: every member's draft has entry ${id} in its HTML and owns it (${JSON.stringify(holders)})`);
check(same(primaries(s), [Number(id)]), `${KIND}: there is one nested entry, no copy (${JSON.stringify(primaries(s))})`);

// B edits the entry in its slideout.
await b.locator(`.ck-editor__main [data-entry-id="${id}"], .ck-editor__main craft-entry`).first().dblclick();
await panel(b).locator('form.slideout-screen').waitFor({ timeout: 10000 });
await panel(b).getByLabel('Block text').first().fill('Nested from A, edited by B');
await panel(b).locator('craft-button[type=submit]').first().click();
await b.locator('.slideout-panel').waitFor({ state: 'detached', timeout: 10000 }).catch(() => b.keyboard.press('Escape'));
s = await stateUntil((s) => Object.values(s.texts).includes('Nested from A, edited by B'));
check(Object.values(s.texts).includes('Nested from A, edited by B'), `${KIND}: B's edit of the entry is stored (${JSON.stringify(s.texts)})`);
check(same(await widgets(a), await widgets(b)), `${KIND}: both editors still have the same nested entry`);

// A moves the entry to the end (what a drag does: one model move).
await withEditor(a, (editor) =>
    editor.model.change((writer) => {
        const root = editor.model.document.getRoot();
        const entry = [...root.getChildren()].find((c) => c.is('element', 'craftEntryModel'));
        writer.move(writer.createRangeOn(entry), writer.createPositionAt(root, 'end'));
    }),
);
check(
    await until(b, () => {
        const root = [...window.CraftMultiplayer.session.bindings.values()].find((x) => x.field === 'fields.richBody').editor.model.document.getRoot();
        return root.getChild(root.childCount - 1)?.is('element', 'craftEntryModel');
    }),
    `${KIND}: B sees the entry at the end`,
);
const wa = await widgets(a);
const wb = await widgets(b);
check(same(wa, wb) && wa.length === 1, `${KIND}: one entry, at the same place on both screens (${JSON.stringify(wa)} / ${JSON.stringify(wb)})`);

// A saves (live entry): the entry goes live, once.
if (KIND === 'live') {
    await b.evaluate(() => {
        window.__mpNotices = [];
        new MutationObserver(() => {
            const text = document.querySelector('.mp-notice')?.textContent;
            if (text && window.__mpNotices.at(-1) !== text) window.__mpNotices.push(text);
        }).observe(document.body, { childList: true, subtree: true, characterData: true });
    });
    await a.waitForTimeout(3000 * SLOW); // the move's autosave
    const save = a.locator('craft-button[type=submit]:visible', { hasText: /^\s*Save\s*$/ }).filter({ hasNot: a.locator('xpath=ancestor::*[contains(@class,"slideout-panel")]') }).first();
    await save.dispatchEvent('click');
    s = await stateUntil((s) => s.canonical.html.length > 0);
    const live = s.canonical;
    check(live.html.length === 1 && same(live.owns, live.html), `live: the saved entry has one nested entry and owns it (${JSON.stringify(live)})`);
    check(s.texts[live.html[0]] === 'Nested from A, edited by B', `live: the saved nested entry has B's text ("${s.texts[live.html[0]]}")`);
    check(await until(b, () => (window.__mpNotices ?? []).some((t) => /saved/i.test(t)), null, 10000), `live: B gets the "saved" notice`);
    // Craft copied A's entry into the live entry with a new ID and deleted A's: the room must use the new ID.
    const liveId = String(live.html[0]);
    check(
        await until(b, (id) => [...window.CraftMultiplayer.session.bindings.values()].find((x) => x.field === 'fields.richBody')?.editor.getData().includes(`data-entry-id="${id}"`), liveId, 10000),
        `live: B's editor now has the saved entry's ID (${JSON.stringify(await widgets(b))}, saved: ${liveId})`,
    );
    // Craft sends A to the entries index after the save: A opens the entry again and joins the room.
    await a.goto(new URL(PAGE_PATH, a.url()).href);
    check(await ready(a), 'live: A is in the room again after the save');
    check(await until(a, (id) => [...window.CraftMultiplayer.session.bindings.values()].find((x) => x.field === 'fields.richBody')?.editor.getData().includes(`data-entry-id="${id}"`), liveId, 10000), `live: A's editor has the saved entry (${liveId})`);
    // B's next autosave stores the saved entry, without a copy.
    await withEditor(b, (editor) => editor.model.change((writer) => writer.insertText(' B after the save', editor.model.document.getRoot().getChild(1), 'end')));
    s = await stateUntil((s) => s[`provisional:${USER_B}`]?.html?.[0] === Number(liveId) && s[`provisional:${USER_B}`]?.owns?.length > 0);
    const draftB = s[`provisional:${USER_B}`];
    check(draftB && same(draftB.html, [Number(liveId)]) && same(draftB.primary, []), `live: B's autosave keeps the saved entry and makes no copy (${JSON.stringify(draftB)})`);
}

// B deletes the entry.
await withEditor(b, (editor) =>
    editor.model.change((writer) => {
        const entry = [...editor.model.document.getRoot().getChildren()].find((c) => c.is('element', 'craftEntryModel'));
        writer.remove(entry);
    }),
);
check(await until(a, () => ![...window.CraftMultiplayer.session.bindings.values()].find((x) => x.field === 'fields.richBody')?.editor.getData().includes('<craft-entry')), `${KIND}: A's editor no longer has the entry`);
s = await stateUntil((s) => members(s).every((m) => m.html.length === 0));
check(members(s).every((m) => m.html.length === 0), `${KIND}: no member's draft has the entry in its HTML (${JSON.stringify(members(s))})`);

check(pageErrors.length === 0, `${KIND}: no page errors (${JSON.stringify(pageErrors.slice(0, 3))})`);

await browser.close();
finish();
