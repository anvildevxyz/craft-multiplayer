// End-to-end test for live values and presence in fields that are not CKEditor fields: Title,
// Plain Text, Number, Dropdown, Checkboxes, Lightswitch, Date, Color, Entries, and the sidebar.
//
//   CRAFT_PASSWORD=… node tests/e2e/fields.mjs
//
// Needs the test content of MultiplayerDemoSeeder (entry "Multiplayer e2e" with its simple fields).
// Use a draft that only this test uses: it types into the draft. Reset the draft first.
// Optional: SAVED_CHECK='…' prints the stored fields as JSON (tests/fixtures/draft-fields.php).

import { caretTo, launch } from './browser.mjs';
import { fixture, required, signIn } from './helpers.mjs';

// RELATED_ID: the entry "Multiplayer test" that the relation field gets (tests/fixtures/e2e-ids.php).
const { CRAFT_URL: BASE, DRAFT_PATH, RELATED_ID: related } = required('CRAFT_URL', 'DRAFT_PATH', 'RELATED_ID');
const RELATED_ID = Number(related);
if (!RELATED_ID) throw new Error(`RELATED_ID is not an entry ID: ${JSON.stringify(related)}`);
const USER_A = process.env.USER_A ?? 'e2e-a';
const USER_B = process.env.USER_B ?? 'e2e-b';
const PASSWORD = process.env.CRAFT_PASSWORD;
const SCREENSHOT = process.env.SCREENSHOT;

if (!PASSWORD) {
    console.error('Set CRAFT_PASSWORD.');
    process.exit(2);
}

const failures = [];
const check = (ok, message) => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${message}`);
    if (!ok) failures.push(message);
};

async function open(browser, user) {
    const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1400, height: 1000 } });
    const page = await context.newPage();
    page.on('console', (m) => {
        if (m.text().includes('[multiplayer]') || m.type() === 'error') console.log(`  [${user} console.${m.type()}] ${m.text()}`);
    });
    page.on('pageerror', (e) => console.log(`  [${user} pageerror] ${e.message}`));
    await signIn(page, user, BASE);
    await page.goto(`${BASE}${DRAFT_PATH}`);
    await page.waitForFunction(() => {
        const s = window.CraftMultiplayer?.status();
        return s?.ready && s.form.length > 5;
    }, null, { timeout: 20000 });
    return page;
}

const status = (page) => page.evaluate(() => window.CraftMultiplayer.status());
// SLOW multiplies the fixed waits, for a slow machine or transport (CI with the HTTP relay: 2).
const settle = (page, ms = 700) => page.waitForTimeout(ms * Number(process.env.SLOW || 1));
const box = (page, path) => page.locator(`[data-ui-control-path='${JSON.stringify(path)}']`).first();
const textInput = (page, path) => box(page, path).locator('input:not([type=hidden]), textarea').first();
/** The value of a control, read through Craft's renderer like the binding does. */
const valueOf = (page, path) =>
    page.evaluate((path) => {
        const form = window.CraftMultiplayer.session.form;
        return form.read(path);
    }, path);
/** Field presence drawn on a page: the name tags per field box. */
const presence = (page) =>
    page.evaluate(() =>
        [...document.querySelectorAll('.mp-field-mark')].map((mark) => {
            // Visible: the browser draws the name tag, and it lies over its field.
            const visible = (el) => el.checkVisibility() && el.getBoundingClientRect().width > 0;
            const field = document.querySelector(`[data-ui-control-path='${mark.dataset.path}']`).closest('craft-field').getBoundingClientRect();
            const ring = mark.querySelector('.mp-field-ring').getBoundingClientRect();
            const layer = document.querySelector('.mp-page-layer');
            const own = (sel) => [...layer.querySelectorAll(sel)].filter((el) => {
                const r = el.getBoundingClientRect();
                return visible(el) && r.top >= field.top - 2 && r.bottom <= field.bottom + 2;
            });
            return {
                path: mark.dataset.path,
                names: [...mark.querySelectorAll('.mp-field-name')].filter(visible).map((n) => n.textContent),
                overField: Math.abs(ring.top - field.top) < 12 && Math.abs(ring.width - field.width) < 16,
                carets: own('.mp-caret').map((c) => c.getBoundingClientRect().left),
                selections: own('.mp-selection').length,
            };
        }),
    );
const unequal = async (page) => (await status(page)).form.filter((f) => !f.equal).map((f) => f.key);

const browser = await launch();
try {
    const a = await open(browser, USER_A);
    const strangers = (await status(a)).members.filter((m) => ![USER_A, USER_B].includes(m.name));
    if (strangers.length) {
        console.error(`Other users are in this draft room: ${strangers.map((m) => m.name).join(', ')}. Use another draft.`);
        process.exit(3);
    }
    const b = await open(browser, USER_B);
    await settle(a, 1200);

    const keys = (await status(a)).form.map((f) => `${f.key}:${f.kind}`);
    check(keys.includes('["title"]:text') && keys.includes('["fields","subtitle"]:text') && keys.includes('["fields","category"]:value') && keys.includes('["slug"]:value'), `The binding finds the controls of both forms: ${keys.length} (${keys.join(' ')})`);
    check(!keys.some((k) => k.includes('richBody')), 'CKEditor fields are left to their own binding');
    check((await unequal(a)).length === 0 && (await unequal(b)).length === 0, 'Both forms equal Yjs after joining');

    // Title: typing arrives live, and concurrent typing merges.
    await textInput(a, ['title']).click();
    await textInput(a, ['title']).evaluate((el) => el.setSelectionRange(el.value.length, el.value.length));
    await a.keyboard.type(' live', { delay: 30 });
    await settle(b);
    check((await textInput(b, ['title']).inputValue()) === 'Multiplayer e2e live', `B sees A's title typing live: "${await textInput(b, ['title']).inputValue()}"`);

    // Presence: B sees A in the title field, with a caret.
    let seen = await presence(b);
    const titleMark = seen.find((p) => p.path === '["title"]');
    check(titleMark?.names.includes(USER_A) && titleMark.overField && titleMark.carets.length === 1, `B sees A's name tag and caret in the title field (${JSON.stringify(seen)})`);

    // Subtitle: both type at the same time, at different ends.
    await textInput(a, ['fields', 'subtitle']).click();
    await textInput(b, ['fields', 'subtitle']).click();
    await a.keyboard.type('start', { delay: 20 });
    await settle(a);
    await caretTo(b, 'end');
    await Promise.all([
        (async () => {
            await caretTo(a, 'start');
            await a.keyboard.type('AAA ', { delay: 35 });
        })(),
        b.keyboard.type(' BBB', { delay: 35 }),
    ]);
    await settle(a, 1000);
    if (process.env.DEBUG) console.log('  carets', await textInput(a, ['fields', 'subtitle']).evaluate((el) => el.selectionStart), await textInput(b, ['fields', 'subtitle']).evaluate((el) => el.selectionStart));
    const subA = await textInput(a, ['fields', 'subtitle']).inputValue();
    const subB = await textInput(b, ['fields', 'subtitle']).inputValue();
    check(subA === subB && subA === 'AAA start BBB', `Concurrent typing in one text field merges: A "${subA}", B "${subB}"`);

    // B's caret stays at its character when A types before it.
    const caretBefore = await textInput(b, ['fields', 'subtitle']).evaluate((el) => el.selectionStart);
    await caretTo(a, 'start');
    await a.keyboard.type('>> ', { delay: 20 });
    await settle(b);
    const caretAfter = await textInput(b, ['fields', 'subtitle']).evaluate((el) => el.selectionStart);
    check(caretAfter === caretBefore + 3, `B's caret moves with A's insert before it: ${caretBefore} → ${caretAfter}`);

    // Undo and redo revert only the user's own text, in the Title and in a Plain Text field.
    // Each member undoes its own text again, so the values stay as before for the next checks.
    for (const path of [['title'], ['fields', 'subtitle']]) {
        const before = await textInput(a, path).inputValue();
        await textInput(a, path).click();
        await caretTo(a, 'end');
        await a.keyboard.type(' mine', { delay: 20 });
        await settle(b);
        await textInput(b, path).click();
        await caretTo(b, 'start');
        await b.keyboard.type('B: ', { delay: 20 });
        await settle(a);
        await textInput(a, path).click();
        await a.keyboard.press('ControlOrMeta+z');
        await settle(b);
        const undone = [await textInput(a, path).inputValue(), await textInput(b, path).inputValue()];
        check(undone[0] === `B: ${before}` && undone[1] === undone[0], `${path.join('.')}: A's undo takes A's text only, B's stays: ${JSON.stringify(undone)}`);
        const caret = await textInput(a, path).evaluate((el) => el.selectionStart);
        check(caret === undone[0].length, `${path.join('.')}: A's caret is where A's text was: ${caret}`);
        await a.keyboard.press('ControlOrMeta+Shift+z');
        await settle(b);
        check((await textInput(b, path).inputValue()) === `B: ${before} mine`, `${path.join('.')}: A's redo brings A's text back on B`);
        await a.keyboard.press('ControlOrMeta+z');
        await textInput(b, path).click();
        await b.keyboard.press('ControlOrMeta+z');
        await settle(a);
        const back = [await textInput(a, path).inputValue(), await textInput(b, path).inputValue()];
        check(back[0] === before && back[1] === before, `${path.join('.')}: each member's undo of its own text gives the value from before: ${JSON.stringify(back)}`);
    }

    // Selection in a textarea is drawn on the other screen.
    await textInput(a, ['fields', 'summary']).click();
    await a.keyboard.type('One line\nand a second line', { delay: 10 });
    await textInput(a, ['fields', 'summary']).evaluate((el) => el.setSelectionRange(4, 15));
    await settle(b);
    seen = await presence(b);
    const summaryMark = seen.find((p) => p.path === '["fields","summary"]');
    check((await textInput(b, ['fields', 'summary']).inputValue()) === 'One line\nand a second line', 'A multi-line text arrives');
    check(summaryMark?.selections >= 2, `B sees A's two-line selection in the summary (${summaryMark?.selections} rects)`);
    if (SCREENSHOT) await b.screenshot({ path: SCREENSHOT, fullPage: true });

    // Value controls: last writer wins for the whole value.
    await box(a, ['fields', 'category']).locator('select').selectOption({ label: 'Review' });
    await box(b, ['fields', 'featured']).locator('craft-switch-button').click();
    await box(a, ['fields', 'channels']).locator('input[type=checkbox]').first().check();
    await box(b, ['fields', 'rating']).locator('input').first().fill('4');
    await box(a, ['fields', 'eventDate']).locator('input[type=date]').fill('2027-03-14');
    await box(a, ['fields', 'accent']).locator('input').first().fill('#ff8800');
    await box(a, ['fields', 'accent']).locator('input').first().blur();
    // An element select modal ends in a writeValue with the chosen elements. Do that directly.
    await a.evaluate((id) => {
        const control = window.CraftMultiplayer.session.form.control(['fields', 'related']);
        control.renderer.exposed.writeValue(['fields', 'related'], { value: [id], props: { elements: [{ id, label: 'Multiplayer test', siteId: window.CraftMultiplayer.session.context.siteId, url: null }] } });
    }, RELATED_ID);
    await box(b, ['slug']).locator('input').first().fill('live-slug');
    await settle(a, 1500);
    // Craft keeps option values base64-encoded in the form: "base64:cmV2aWV3" is "review".
    const decode = (v) => (typeof v === 'string' && v.startsWith('base64:') ? atob(v.slice(7)) : Array.isArray(v) ? v.map(decode) : v);
    const pick = (v) => JSON.stringify(decode(v?.value));
    const results = {};
    for (const path of [['fields', 'category'], ['fields', 'featured'], ['fields', 'channels'], ['fields', 'rating'], ['fields', 'eventDate'], ['fields', 'accent'], ['fields', 'related'], ['slug']]) {
        const va = pick(await valueOf(a, path));
        const vb = pick(await valueOf(b, path));
        results[path.at(-1)] = va === vb ? va : `A ${va} ≠ B ${vb}`;
    }
    const ok = (name, test) => check(test(results[name]), `${name}: ${results[name]}`);
    ok('category', (v) => v === '"review"');
    ok('featured', (v) => v === 'true');
    ok('channels', (v) => v === '["web"]');
    ok('rating', (v) => v?.includes('"4"') || v?.includes(':4'));
    ok('eventDate', (v) => v?.includes('2027-03-14'));
    ok('accent', (v) => v?.includes('ff8800'));
    ok('related', (v) => v === `[${RELATED_ID}]`);
    ok('slug', (v) => v === '"live-slug"');
    // Craft draws the chip after a render request of its own: wait for it in the field's visible text.
    const chipStart = Date.now();
    let chip = '';
    while (!chip.includes('Multiplayer test') && Date.now() - chipStart < 8000) {
        chip = await box(b, ['fields', 'related']).innerText();
        if (!chip.includes('Multiplayer test')) await b.waitForTimeout(200);
    }
    check(chip.includes('Multiplayer test'), `B shows the relation chip that A chose (${Date.now() - chipStart} ms)`);

    // Presence for a value control.
    await box(b, ['fields', 'category']).locator('select').focus();
    await settle(a);
    seen = await presence(a);
    check(seen.some((p) => p.path === '["fields","category"]' && p.names.includes(USER_B)), `A sees B's name tag on the dropdown (${JSON.stringify(seen.map((p) => [p.path, p.names]))})`);

    // Same field, same time: the last writer wins on both screens.
    await Promise.all([box(a, ['fields', 'category']).locator('select').selectOption({ label: 'News' }), box(b, ['fields', 'category']).locator('select').selectOption({ label: 'Opinion' })]);
    await settle(a, 1000);
    const ca = pick(await valueOf(a, ['fields', 'category']));
    const cb = pick(await valueOf(b, ['fields', 'category']));
    check(ca === cb, `A concurrent dropdown change ends the same on both screens: ${ca} / ${cb}`);

    // A late joiner gets every value.
    const c = await open(browser, USER_A);
    await settle(c, 1500);
    const lateTitle = await textInput(c, ['title']).inputValue();
    const lateSub = await textInput(c, ['fields', 'subtitle']).inputValue();
    check(lateTitle === 'Multiplayer e2e live' && lateSub === subA.replace(/^/, '>> ') && (await unequal(c)).length === 0, `A late joiner gets all values: "${lateTitle}", "${lateSub}"`);
    check((await unequal(a)).length === 0 && (await unequal(b)).length === 0, `All forms equal Yjs at the end (${[...(await unequal(a)), ...(await unequal(b))].join(' ')})`);

    if (process.env.SAVED_CHECK) {
        await settle(a, 6000);
        const saved = fixture(process.env.SAVED_CHECK);
        check(saved.title === 'Multiplayer e2e live' && saved.subtitle === lateSub && saved.slug === 'live-slug' && saved.featured === true && JSON.stringify(saved.related) === `[${RELATED_ID}]`, `The stored draft has the merged values: ${JSON.stringify(saved)}`);
    }
} finally {
    await browser.close();
}

console.log(failures.length ? `${failures.length} checks failed.` : 'All checks passed.');
process.exit(failures.length ? 1 : 0);
