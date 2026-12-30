// End-to-end test for saving a live entry while others still edit it.
//
//   CRAFT_PASSWORD=… STATE='<command>' node tests/e2e/publish.mjs
//
// Two users co-edit the live entry. A edits a card in a slideout, B adds a card, then A clicks "Save".
// The entry must have everything. B keeps editing and clicks "Save" too: the entry must keep A's work.
// The save request of the page names its room (the header X-Multiplayer-Room): only then does the room
// get "saved the entry", and not the notice of a change from outside the room.
// Reset the live entry first (draft-reset.php with LIVE=1): it also deletes its provisional drafts.
//   STATE  a shell command that prints the live entry as JSON (tests/fixtures/entry-state.php):
//          title, subtitle, summary, cards and blocks ([{id, text}]), provisionalDrafts.

import { caretTo, launch } from './browser.mjs';
import { fixture, required, saveButton, signIn } from './helpers.mjs';

const { CRAFT_URL: BASE, ENTRY_PATH } = required('CRAFT_URL', 'ENTRY_PATH');
const USER_A = process.env.USER_A ?? 'e2e-a';
const USER_B = process.env.USER_B ?? 'e2e-b';
const PASSWORD = process.env.CRAFT_PASSWORD;

if (!PASSWORD || !process.env.STATE) {
    console.error('Set CRAFT_PASSWORD and STATE.');
    process.exit(2);
}

let failed = 0;
const check = (ok, label) => {
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
};
// SLOW multiplies the fixed waits, for a slow machine or transport (CI with the HTTP relay: 2).
const settle = (page, ms = 800) => page.waitForTimeout(ms * Number(process.env.SLOW || 1));
const state = () => fixture(process.env.STATE);

async function open(browser, user) {
    const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1400, height: 1100 } });
    const page = await context.newPage();
    page.on('console', (m) => {
        if (m.text().includes('[multiplayer]') || m.type() === 'error') console.log(`  [${user} console.${m.type()}] ${m.text().slice(0, 300)}`);
    });
    page.on('pageerror', (e) => console.log(`  [${user} pageerror] ${e.message}`));
    page.on('response', async (r) => {
        if (r.request().method() !== 'POST' || r.status() < 400) return;
        const body = process.env.DEBUG ? ` ${(await r.text().catch(() => '')).slice(0, 300)} <- ${(r.request().postData() ?? '').slice(0, 300)}` : '';
        console.log(`  [${user} HTTP ${r.status()}] ${r.url().replace(BASE, '')}${body}`);
    });
    await signIn(page, user, BASE);
    await openEntry(page);
    return page;
}

async function openEntry(page) {
    await page.goto(`${BASE}${ENTRY_PATH}`);
    await page.waitForFunction(() => window.CraftMultiplayer?.status()?.ready && window.CraftMultiplayer.status().form.length > 20, null, { timeout: 20000 });
}

const control = (page, path) => page.locator(`#content-main [data-ui-control-path='${JSON.stringify(path)}']`).first();
const textInput = (page, path) => control(page, path).locator('input:not([type=hidden]), textarea').first();
const tab = async (page, name) => {
    await page.getByRole('tab', { name }).click();
    await settle(page, 400);
};
const panel = (page) => page.locator('.slideout-panel').last();
const cardIds = (page) => page.evaluate(() => window.CraftMultiplayer.session.form.read(['fields', 'cards'])?.value ?? []);
const room = (page) => page.evaluate(() => window.CraftMultiplayer.status()?.room ?? null);
/** The save of an element form: Craft's action elements/save or elements/apply-draft, not the autosave (elements/save-draft). */
const isSave = (request) => request.method() === 'POST' && /actions\/elements\/(save|apply-draft)(\?|$)/.test(decodeURIComponent(request.url()));

(async () => {
    const browser = await launch();
    const a = await open(browser, USER_A);
    const b = await open(browser, USER_B);
    check((await room(a)) === (await room(b)) && (await room(a))?.startsWith('multiplayer.entry.'), `Both users are in the live entry room (${await room(a)})`);
    const start = state();

    // Edits before the save.
    await textInput(a, ['fields', 'subtitle']).fill('Subtitle from A');
    await textInput(b, ['fields', 'summary']).fill('Summary from B');
    await settle(a, 2000);
    check((await textInput(b, ['fields', 'subtitle']).inputValue()) === 'Subtitle from A' && (await textInput(a, ['fields', 'summary']).inputValue()) === 'Summary from B', 'Both edits arrive on both screens');

    // A edits the first card in a slideout and saves it there.
    await tab(a, 'More fields');
    await tab(b, 'More fields');
    const firstCard = start.cards[0].id;
    const card = a.locator(`[data-ui-control-path='["fields","cards"]'] craft-card[data-id="${firstCard}"]`);
    await card.scrollIntoViewIfNeeded();
    await card.dblclick();
    await panel(a).locator('form.slideout-screen').waitFor({ timeout: 10000 });
    const blockText = panel(a).locator(`[data-ui-control-path='["fields","blockText"]'] input`).first();
    await blockText.click();
    await caretTo(a, 'end');
    await a.keyboard.type(' (edited by A)', { delay: 10 });
    await panel(a).locator('craft-button[type=submit]').click();
    await a.locator('.slideout-panel').waitFor({ state: 'detached', timeout: 10000 }).catch(() => a.keyboard.press('Escape'));
    await settle(a, 3000);

    // B types in the first Matrix block (inline).
    const firstBlock = await b.evaluate(() => window.CraftMultiplayer.session.form.read(['fields', 'blocks'])?.value?.sortOrder?.[0]);
    const blockInput = (page) => page.locator(`[data-ui-control-path='${JSON.stringify(['fields', 'blocks', 'entries', firstBlock, 'fields', 'blockText'])}'] input`).first();
    await blockInput(b).click();
    await caretTo(b, 'end');
    await b.keyboard.type(' (B)', { delay: 15 });
    await settle(b, 1500);
    check((await blockInput(a).inputValue()) === 'First block (B)', `A sees B's text in the Matrix block ("${await blockInput(a).inputValue()}")`);

    // B adds a card.
    const before = await cardIds(b);
    const add = b.locator(`[data-ui-control-path='["fields","cards"]'] craft-button`, { hasText: 'New entry' }).last();
    await add.scrollIntoViewIfNeeded();
    await add.click({ force: true });
    await panel(b).locator('form.slideout-screen').waitFor({ timeout: 10000 });
    await panel(b).locator('input[name="fields[blockText]"]').fill('Card from B');
    await panel(b).locator('craft-button[type=submit]').click();
    await b.locator('.slideout-panel').waitFor({ state: 'detached', timeout: 10000 }).catch(() => b.keyboard.press('Escape'));
    await settle(b, 3500);
    const listA = await cardIds(a);
    const listB = await cardIds(b);
    check(listB.length === before.length + 1 && JSON.stringify(listA) === JSON.stringify(listB), `Both lists have the edited card and B's new card (${listA} / ${listB})`);

    // A saves.
    // The notice hides after 8 s, and the checks below can take longer on a slow machine: B records every
    // notice text from now on.
    await b.evaluate(() => {
        window.__mpNotices = [];
        new MutationObserver(() => {
            const text = document.querySelector('.mp-notice')?.textContent;
            if (text && window.__mpNotices.at(-1) !== text) window.__mpNotices.push(text);
        }).observe(document.body, { childList: true, subtree: true, characterData: true });
    });
    await tab(a, 'Content');
    // The request of the page's "Save": Craft applies A's provisional draft (or saves the entry).
    const roomA = await room(a);
    const saveRequest = a.waitForRequest(isSave, { timeout: 15000 }).catch(() => null);
    // A message ("Entry saved.") can cover the button: send the click to the button itself.
    await saveButton(a).dispatchEvent('click');
    const saveA = await saveRequest;
    check(saveA?.headers()['x-multiplayer-room'] === roomA, `A's save request names the room (${saveA ? `${saveA.url().replace(BASE, '')}: ${saveA.headers()['x-multiplayer-room'] ?? 'no header'}` : 'no save request'})`);
    await a.waitForURL((url) => !url.href.includes(ENTRY_PATH) || url.href !== `${BASE}${ENTRY_PATH}`, { timeout: 15000 }).catch(() => {});
    await settle(a, 3000);
    console.log(`  A is now on ${a.url().replace(BASE, '')}`);
    const afterA = state();
    console.log(`  entry after A's save: ${JSON.stringify(afterA)}`);
    check(afterA.subtitle === 'Subtitle from A' && afterA.summary === 'Summary from B', 'A\'s save stores both users\' field edits');
    check(afterA.cards.some((c) => String(c.text).endsWith('(edited by A)')), 'A\'s save stores the card that A edited');
    check(afterA.cards.some((c) => c.text === 'Card from B'), 'A\'s save stores the card that B added');
    check(afterA.cards.length === start.cards.length + 1, `The entry has each card once (${afterA.cards.length})`);
    check(afterA.blocks[0]?.text === 'First block (B)', `A's save stores B's text in the Matrix block ("${afterA.blocks[0]?.text}")`);

    // B's card list follows the saved entry, and B sees who saved.
    const savedIds = afterA.cards.map((c) => String(c.id));
    await b.waitForFunction((ids) => JSON.stringify(window.CraftMultiplayer.session.form.read(['fields', 'cards'])?.value) === JSON.stringify(ids), savedIds, { timeout: 10000 }).catch(() => {});
    check(JSON.stringify(await cardIds(b)) === JSON.stringify(savedIds), `B's card list is the saved list (${await cardIds(b)} / ${savedIds})`);
    const notices = await b.evaluate(() => window.__mpNotices ?? []);
    check(notices.some((n) => n.includes(USER_A) && n.includes('saved the entry')), `B sees who saved: ${JSON.stringify(notices)}`);
    check(!notices.some((n) => n.includes('outside the live session')), 'B gets no notice of a change from outside the room');

    // A comes back, B keeps editing.
    const bRoom = await room(b);
    check(!!bRoom?.startsWith('multiplayer.entry.'), `B is still in the room (${bRoom})`);
    // Opening alone makes no provisional draft for A: the room equals the saved entry.
    await openEntry(a);
    await settle(a, 3000);
    const creators = Object.values(state().provisionalDrafts ?? {});
    const idA = await a.evaluate(() => window.CraftMultiplayer.session.context.userId);
    check(!creators.map(String).includes(String(idA)) && creators.length <= 1, `A gets no provisional draft by opening the entry again (draft creators: ${creators}, A: ${idA})`);
    await tab(b, 'Content');
    await textInput(b, ['fields', 'summary']).click();
    await caretTo(b, 'end');
    await b.keyboard.type(' + more', { delay: 20 });
    await settle(b, 3000);
    const cardsB = await cardIds(b);
    console.log(`  B's card list after A's save: ${cardsB}`);

    // A sees B's new text: it is not saved yet, so A's autosave keeps it in a draft of A's own.
    check((await textInput(a, ['fields', 'summary']).inputValue()) === 'Summary from B + more', `A, back on the entry, sees B's new text ("${await textInput(a, ['fields', 'summary']).inputValue()}")`);

    // B saves, with Ctrl/Cmd+S: the same request as the button, with the room's name.
    const roomB = await room(b);
    const shortcutRequest = b.waitForRequest(isSave, { timeout: 8000 }).catch(() => null);
    await textInput(b, ['fields', 'summary']).click();
    await b.keyboard.press('ControlOrMeta+s');
    const saveB = await shortcutRequest;
    check(saveB?.headers()['x-multiplayer-room'] === roomB, `B's save with Ctrl/Cmd+S names the room (${saveB ? saveB.headers()['x-multiplayer-room'] ?? 'no header' : 'no save request'})`);
    // The shortcut did not save (the focus was not in the form): the button does.
    // A message ("Entry saved.") can cover the button: send the click to the button itself.
    if (!saveB) await saveButton(b).dispatchEvent('click');
    await b.waitForURL((url) => url.href !== `${BASE}${ENTRY_PATH}`, { timeout: 15000 }).catch(() => {});
    await settle(b, 3000);
    const afterB = state();
    console.log(`  entry after B's save: ${JSON.stringify(afterB)}`);
    check(afterB.summary === 'Summary from B + more', 'B\'s save stores B\'s new text');
    check(afterB.subtitle === 'Subtitle from A', 'B\'s save keeps A\'s subtitle');
    check(afterB.cards.some((c) => String(c.text).endsWith('(edited by A)')) && afterB.cards.some((c) => c.text === 'Card from B'), 'B\'s save keeps the edited card and B\'s card');
    check(afterB.cards.length === start.cards.length + 1, `The entry still has each card once (${afterB.cards.length})`);
    check(afterB.blocks[0]?.text === 'First block (B)', `B's save keeps the Matrix block text ("${afterB.blocks[0]?.text}")`);

    await browser.close();
    console.log(failed ? `${failed} checks failed.` : 'All checks passed.');
    process.exit(failed ? 1 : 0);
})().catch((error) => {
    console.error(error);
    process.exit(1);
});
