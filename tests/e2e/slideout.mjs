// End-to-end test for slideouts: two users co-edit a nested entry (a card of the shared draft) in a
// slideout, and the main form stays apart.
//
//   CRAFT_PASSWORD=… node tests/e2e/slideout.mjs
//
// Needs the test content of MultiplayerDemoSeeder (the cards field, and blockRich in the textBlock
// type). Reset the e2e draft first.
//   CARD_CHECK  optional: a shell command that prints the stored fields of a card as JSON. "{id}" in
//               the command is the card's element ID.

import { caretTo, launch } from './browser.mjs';
import { fixture, required, signIn } from './helpers.mjs';

const { CRAFT_URL: BASE, DRAFT_PATH } = required('CRAFT_URL', 'DRAFT_PATH');
const USER_A = process.env.USER_A ?? 'e2e-a';
const USER_B = process.env.USER_B ?? 'e2e-b';
const PASSWORD = process.env.CRAFT_PASSWORD;
const SCREENSHOT = process.env.SCREENSHOT;

if (!PASSWORD) {
    console.error('Set CRAFT_PASSWORD.');
    process.exit(2);
}

let failed = 0;
const check = (ok, label) => {
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
};
// SLOW multiplies the fixed waits, for a slow machine or transport (CI with the HTTP relay: 2).
const settle = (page, ms = 800) => page.waitForTimeout(ms * Number(process.env.SLOW || 1));

async function open(browser, user) {
    const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1400, height: 1100 } });
    const page = await context.newPage();
    page.saves = [];
    page.on('console', (m) => {
        if (m.text().includes('[multiplayer]') || m.type() === 'error') console.log(`  [${user} console.${m.type()}] ${m.text().slice(0, 300)}`);
    });
    page.on('pageerror', (e) => console.log(`  [${user} pageerror] ${e.message}`));
    page.on('request', (r) => {
        if (r.method() === 'POST' && r.url().includes('/elements/save-draft')) page.saves.push(r.postData() ?? '');
    });
    await signIn(page, user, BASE);
    await page.goto(`${BASE}${DRAFT_PATH}`);
    await page.waitForFunction(() => window.CraftMultiplayer?.status()?.ready && window.CraftMultiplayer.status().form.length > 20, null, { timeout: 20000 });
    await page.getByRole('tab', { name: 'More fields' }).click();
    await settle(page);
    return page;
}

const panel = (page) => page.locator('.slideout-panel').last();
const inPanel = (page, path) => panel(page).locator(`[data-ui-control-path='${JSON.stringify(path)}']`).first();
const panelText = (page, path) => inPanel(page, path).locator('input:not([type=hidden]), textarea').first();
const panelRich = (page) => panel(page).locator('.ck-editor__editable').first();
const mainTitle = (page) => page.locator('#content-main [data-ui-control-path=\'["title"]\'] input').first();

/** Opens a card of the draft in a slideout, and waits until the binding has its scope. */
async function openCard(page, id) {
    const card = page.locator(`[data-ui-control-path='["fields","cards"]'] [data-id="${id}"]`).first();
    await card.scrollIntoViewIfNeeded();
    await card.dblclick();
    await panel(page).locator('form.slideout-screen').waitFor({ timeout: 10000 });
    await page
        .waitForFunction((scope) => window.CraftMultiplayer.status().slideouts.some((s) => s.scope === scope && s.form.length >= 3), `element:${id}`, { timeout: 10000 })
        .catch(async (error) => {
            const state = await page.evaluate(() => ({
                href: document.querySelector('.slideout-panel .slideout-screen__edit-link')?.getAttribute('href'),
                owners: window.CraftMultiplayer.session?.context.owners,
                cards: [...document.querySelectorAll('[data-id][data-owner-id]')].map((el) => `${el.dataset.id}@${el.dataset.ownerId}`),
                slideouts: window.CraftMultiplayer.status()?.slideouts.map((s) => s.scope),
            }));
            console.log(`  The slideout of card ${id} has no scope:`, JSON.stringify(state));
            throw error;
        });
}

const scopeStatus = (page, id) => page.evaluate((scope) => window.CraftMultiplayer.status().slideouts.find((s) => s.scope === scope)?.form ?? [], `element:${id}`);

const browser = await launch();
try {
    const a = await open(browser, USER_A);
    const strangers = (await a.evaluate(() => window.CraftMultiplayer.status().members)).filter((m) => ![USER_A, USER_B].includes(m.name));
    if (strangers.length) {
        console.error(`Other users are in this draft room: ${strangers.map((m) => m.name).join(', ')}. Use another draft.`);
        process.exit(3);
    }
    const b = await open(browser, USER_B);
    await settle(a, 1500);

    const { owner, id } = await a.evaluate(() => {
        // A shared draft owns its cards. In a live entry, the entry or the user's provisional draft does.
        const owners = window.CraftMultiplayer.session.context.owners;
        const card = [...document.querySelectorAll(`[data-ui-control-path='["fields","cards"]'] [data-id][data-owner-id]`)].find((el) => owners.includes(el.dataset.ownerId));
        return { owner: owners.join(' or '), id: card?.dataset.id };
    });
    check(!!id, `The draft (element ${owner}) has a card to open (${id})`);
    const titleBefore = await mainTitle(a).inputValue();

    await openCard(a, id);
    await openCard(b, id);
    await settle(b, 1500);
    const slideoutTitle = await panelText(a, ['title']).inputValue();
    check(slideoutTitle !== titleBefore, `The slideout title is the card's, not the page's: "${slideoutTitle}" (page: "${titleBefore}")`);
    const leaked = [...a.saves, ...b.saves].filter((body) => body.includes(`"elementId":${id}`) && body.includes(JSON.stringify(titleBefore)));
    check(leaked.length === 0, `No autosave of the card carries the page's title (${leaked.length})`);
    const outside = await a.evaluate(() => !!document.querySelector('.slideout-panel')?.closest('#content-main'));
    check(!outside, 'The slideout is outside #content-main (the page binds no editor in it)');

    await panelText(a, ['fields', 'blockText']).click();
    await caretTo(a, 'end');
    await a.keyboard.type(' + A', { delay: 20 });
    await settle(b, 1200);
    const textA = await panelText(a, ['fields', 'blockText']).inputValue();
    check(textA.endsWith(' + A') && (await panelText(b, ['fields', 'blockText']).inputValue()) === textA, `Plain text in the slideout arrives live: "${textA}"`);

    await panelText(a, ['fields', 'blockText']).evaluate((el) => el.setSelectionRange(0, 0));
    await panelText(b, ['fields', 'blockText']).click();
    await panelText(b, ['fields', 'blockText']).evaluate((el) => el.setSelectionRange(el.value.length, el.value.length));
    await panelText(a, ['fields', 'blockText']).focus();
    await Promise.all([a.keyboard.type('A> ', { delay: 30 }), b.keyboard.type(' <B', { delay: 30 })]);
    await settle(a, 1500);
    const merged = await panelText(a, ['fields', 'blockText']).inputValue();
    check(merged === (await panelText(b, ['fields', 'blockText']).inputValue()) && merged.startsWith('A> ') && merged.endsWith(' <B'), `Concurrent typing in the slideout merges: "${merged}"`);

    await panelText(a, ['fields', 'blockText']).click();
    await settle(b, 800);
    const mark = await b.evaluate((scope) => {
        const layer = document.querySelector(`.mp-page-layer[data-scope="${scope}"]`);
        const m = layer?.querySelector('.mp-field-mark[data-path=\'["fields","blockText"]\']');
        const panel = document.querySelector('.slideout-panel');
        let z = 0;
        for (let n = panel; n && n !== document.body; n = n.parentElement) {
            const v = Number.parseInt(getComputedStyle(n).zIndex, 10);
            if (Number.isFinite(v)) z = Math.max(z, v);
        }
        const pageMarks = [...(document.querySelector('.mp-page-layer[data-scope="page"]')?.querySelectorAll('.mp-field-mark') ?? [])].map((x) => x.dataset.path);
        return { name: m?.querySelector('.mp-field-name')?.textContent, visible: m?.querySelector('.mp-field-name')?.checkVisibility(), above: Number(layer?.style.zIndex) > z, pageMarks };
    }, `element:${id}`);
    check(mark.name === USER_A && mark.visible && mark.above, `B sees A's name tag in the slideout, above the panel (${JSON.stringify(mark)})`);
    check(!mark.pageMarks.includes('["fields","blockText"]') && !mark.pageMarks.includes('["title"]'), `The page draws no mark for a slideout field (${JSON.stringify(mark.pageMarks)})`);

    await inPanel(b, ['fields', 'blockFlag']).locator('craft-switch-button').click();
    await settle(a, 1200);
    const flag = await a.evaluate((scope) => {
        const entry = [...window.CraftMultiplayer.session.slideouts.values()].find((s) => s.scope.id === scope);
        return entry?.form.read(['fields', 'blockFlag'])?.value;
    }, `element:${id}`);
    check(flag === true, `A lightswitch in the slideout arrives (${flag})`);

    await panelRich(a).click();
    await a.keyboard.type('Rich from A', { delay: 20 });
    await settle(b, 1500);
    const richB = await panelRich(b).innerText();
    check(richB.includes('Rich from A'), `CKEditor in the slideout arrives live: "${richB.trim()}"`);
    await panelRich(b).click();
    await b.keyboard.press('ControlOrMeta+End');
    await b.keyboard.type(' and B', { delay: 20 });
    await settle(a, 1500);
    const richA = (await panelRich(a).innerText()).trim();
    check(richA === (await panelRich(b).innerText()).trim() && richA.includes('and B'), `CKEditor edits from both sides end equal: "${richA}"`);

    check((await mainTitle(a).inputValue()) === titleBefore && (await mainTitle(b).inputValue()) === titleBefore, `The page title did not change ("${await mainTitle(b).inputValue()}")`);
    const pageRich = await a.evaluate(() => window.CraftMultiplayer.session.doc.getXmlFragment('fields.blockRich').length);
    check(pageRich === 0, 'The slideout CKEditor field has its own Yjs fragment, not the page path');
    const sa = await scopeStatus(a, id);
    const sb = await scopeStatus(b, id);
    check(sa.every((c) => c.equal) && sb.every((c) => c.equal), `Both slideout forms equal Yjs (${sa.length} and ${sb.length} controls)`);
    if (SCREENSHOT) await b.screenshot({ path: SCREENSHOT });

    // A saves the card. B's slideout edits B's own provisional draft with the same content; B cancels.
    await panel(a).locator('craft-button[type=submit]', { hasText: 'Save' }).first().click();
    await a.locator('.slideout-panel').waitFor({ state: 'detached', timeout: 10000 }).catch(() => {});
    await settle(a, 2500);
    check((await a.evaluate(() => window.CraftMultiplayer.status().slideouts.length)) === 0, 'A closed its slideout, and its scope ended');
    // B's slideout keeps the merged content after A's save.
    check((await panelText(b, ['fields', 'blockText']).inputValue()) === merged, 'B keeps the merged text after A saves');
    await b.keyboard.press('Escape');
    await b.locator('.slideout-panel').waitFor({ state: 'detached', timeout: 10000 }).catch(() => {});
    await settle(b, 1000);
    check((await b.evaluate(() => window.CraftMultiplayer.status().slideouts.length)) === 0, 'B closed its slideout, and its scope ended');
    const pageForm = await b.evaluate(() => window.CraftMultiplayer.status().form.filter((c) => !c.equal).map((c) => c.key));
    check(pageForm.length === 0, `The page form still equals Yjs (${pageForm.join(' ')})`);

    if (process.env.CARD_CHECK) {
        const saved = fixture(process.env.CARD_CHECK, { id });
        console.log(`  stored: ${JSON.stringify(saved)}`);
        check(saved.blockText === merged, `Stored blockText: ${JSON.stringify(saved.blockText)}`);
        check(saved.blockFlag === true, `Stored blockFlag: ${saved.blockFlag}`);
        check(String(saved.blockRich).includes('Rich from A') && String(saved.blockRich).includes('and B'), `Stored blockRich: ${JSON.stringify(saved.blockRich)}`);
        check(saved.title !== titleBefore, `Stored title is the card's own: ${JSON.stringify(saved.title)}`);
    }
} finally {
    await browser.close();
}

console.log(failed ? `${failed} checks failed.` : 'All checks passed.');
process.exit(failed ? 1 : 0);
