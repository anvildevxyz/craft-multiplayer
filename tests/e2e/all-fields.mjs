// End-to-end test for the "More fields" tab: every other field type of Craft 6, with two users.
// Email, Link, Money, Range, Time, Radio Buttons, Button Group, Multi-select, Country, Icon, JSON,
// Markdown, Table, Users, Assets, Content Block, Matrix (inline and cards).
//
//   CRAFT_PASSWORD=… IDS='…' node tests/e2e/all-fields.mjs
//
// Needs the test content of MultiplayerDemoSeeder. Reset the e2e draft first.
//   IDS          a shell command that prints {"assets":[{id,label}],"users":[{id,label}]} (tests/fixtures/ids.php)
//   SAVED_CHECK  optional: a shell command that prints the stored fields as JSON (draft-fields.php)

import { caretTo, launch } from './browser.mjs';
import { fixture, required, signIn } from './helpers.mjs';

const { CRAFT_URL: BASE, DRAFT_PATH } = required('CRAFT_URL', 'DRAFT_PATH');
const USER_A = process.env.USER_A ?? 'e2e-a';
const USER_B = process.env.USER_B ?? 'e2e-b';
const PASSWORD = process.env.CRAFT_PASSWORD;
const SCREENSHOT = process.env.SCREENSHOT;
const ONLY = process.env.ONLY ? new Set(process.env.ONLY.split(',')) : null;

if (!PASSWORD || !process.env.IDS) {
    console.error('Set CRAFT_PASSWORD and IDS.');
    process.exit(2);
}
const ids = fixture(process.env.IDS);

const failures = [];
const check = (ok, message) => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${message}`);
    if (!ok) failures.push(message);
};
const section = (name) => !ONLY || ONLY.has(name);

async function open(browser, user) {
    const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1400, height: 1100 } });
    const page = await context.newPage();
    page.on('console', (m) => {
        if (m.text().includes('[multiplayer]') || m.type() === 'error') console.log(`  [${user} console.${m.type()}] ${m.text().slice(0, 300)}`);
    });
    page.on('pageerror', (e) => console.log(`  [${user} pageerror] ${e.message}`));
    page.on('response', async (r) => {
        if (r.status() < 400) return;
        const body = r.url().includes('/actions/') ? (await r.text().catch(() => '')).slice(0, 400) : '';
        console.log(`  [${user} HTTP ${r.status()}] ${r.url()} ${body}`);
    });
    page.on('request', (r) => {
        if (process.env.LOG_REQUESTS && r.method() === 'POST' && !r.url().includes('/login')) console.log(`  [${user} POST] ${r.url().replace(BASE, '')} ${(r.postData() ?? '').slice(0, 300)}`);
    });
    await signIn(page, user, BASE);
    await page.goto(`${BASE}${DRAFT_PATH}`);
    await page.waitForFunction(() => window.CraftMultiplayer?.status()?.ready && window.CraftMultiplayer.status().form.length > 20, null, { timeout: 20000 });
    await page.getByRole('tab', { name: 'More fields' }).click();
    await page.waitForTimeout(500);
    return page;
}

const status = (page) => page.evaluate(() => window.CraftMultiplayer.status());
// SLOW multiplies the fixed waits, for a slow machine or transport (CI with the HTTP relay: 2).
const settle = (page, ms = 800) => page.waitForTimeout(ms * Number(process.env.SLOW || 1));
const box = (page, path) => page.locator(`[data-ui-control-path='${JSON.stringify(path)}']`).first();
const field = (page, handle) => box(page, ['fields', handle]);
// Vue can draw a control again between Playwright's lookup and its scroll (after a props reload on a
// live entry). Try again then.
async function scrollTo(locator) {
    for (let i = 0; ; i++) {
        try {
            return await locator.scrollIntoViewIfNeeded({ timeout: 5000 });
        } catch (e) {
            if (i >= 5 || !/not attached/.test(e.message)) throw e;
            await new Promise((r) => setTimeout(r, 200));
        }
    }
}
const textOf = (page, path) => box(page, path).locator('input:not([type=hidden]), textarea').first();
const valueOf = (page, path) => page.evaluate((path) => window.CraftMultiplayer.session.form.read(path), path);
// Craft keeps option values base64-encoded in the form: "base64:cmV2aWV3" is "review".
const decode = (v) => (typeof v === 'string' && v.startsWith('base64:') ? atob(v.slice(7)) : Array.isArray(v) ? v.map(decode) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, decode(x)])) : v);
// JSON with sorted keys: the order of keys in an object does not matter to Craft.
const canonical = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((n) => [n, x[n]])) : x));
const same = async (a, b, path) => {
    const va = canonical(decode((await valueOf(a, path))?.value));
    const vb = canonical(decode((await valueOf(b, path))?.value));
    return { equal: va === vb, a: va, b: vb };
};
/** Writes a value like an element select modal or a picker does at its end. */
// The site of the page's room: element chips carry it.
const siteOf = (page) => page.evaluate(() => window.CraftMultiplayer.session.context.siteId);
const writeLikeModal = (page, path, next) =>
    page.evaluate(({ path, next }) => window.CraftMultiplayer.session.form.control(path).renderer.exposed.writeValue(path, next), { path, next });
const unequal = async (page) => (await status(page)).form.filter((f) => !f.equal).map((f) => f.key);
const blockKeys = async (page) => {
    const v = (await valueOf(page, ['fields', 'blocks']))?.value;
    return v?.sortOrder ?? [];
};
const blockText = (page, uid) => textOf(page, ['fields', 'blocks', 'entries', uid, 'fields', 'blockText']);

const browser = await launch();
try {
    const a = await open(browser, USER_A);
    const strangers = (await status(a)).members.filter((m) => ![USER_A, USER_B].includes(m.name));
    if (strangers.length) {
        console.error(`Other users are in this draft room: ${strangers.map((m) => m.name).join(', ')}. Use another draft.`);
        process.exit(3);
    }
    const b = await open(browser, USER_B);
    await settle(a, 1500);
    check((await unequal(a)).length === 0 && (await unequal(b)).length === 0, `Both forms equal Yjs after joining (${(await status(a)).form.length} controls)`);

    if (section('text')) {
        await textOf(a, ['fields', 'email']).click();
        await a.keyboard.type('team@example.com', { delay: 15 });
        await textOf(b, ['fields', 'meta']).click();
        await b.keyboard.type('{"a": 1}', { delay: 15 });
        await textOf(a, ['fields', 'notesMd']).click();
        await a.keyboard.type('# Heading\n\n- one\n- two', { delay: 10 });
        await settle(a, 1000);
        check((await textOf(b, ['fields', 'email']).inputValue()) === 'team@example.com', 'Email: typing arrives live');
        check((await textOf(a, ['fields', 'meta']).inputValue()) === '{"a": 1}', 'JSON: typing arrives live');
        // The Markdown editor continues a list on Enter by itself, so compare the two screens.
        const mdA = await textOf(a, ['fields', 'notesMd']).inputValue();
        check(mdA.startsWith('# Heading') && mdA.includes('two') && (await textOf(b, ['fields', 'notesMd']).inputValue()) === mdA, `Markdown: typing arrives live: ${JSON.stringify(mdA)}`);

        // Both type in the Markdown field at the same time, at the start and at the end.
        await textOf(b, ['fields', 'notesMd']).click();
        await textOf(a, ['fields', 'notesMd']).evaluate((el) => el.setSelectionRange(0, 0));
        await textOf(b, ['fields', 'notesMd']).evaluate((el) => el.setSelectionRange(el.value.length, el.value.length));
        await Promise.all([a.keyboard.type('Intro\n', { delay: 30 }), b.keyboard.type('\n- three', { delay: 30 })]);
        await settle(a, 1000);
        const md = await textOf(a, ['fields', 'notesMd']).inputValue();
        check(md === (await textOf(b, ['fields', 'notesMd']).inputValue()) && md.startsWith('Intro\n# Heading') && md.endsWith('three'), `Markdown: concurrent typing merges: ${JSON.stringify(md)}`);
    }

    if (section('values')) {
        // Link: the type select and the URL input.
        const link = field(a, 'website');
        await link.locator('select').selectOption({ label: 'URL' });
        await link.locator('input:visible').first().fill('https://craftcms.com');
        await link.locator('input:visible').first().blur();
        await field(b, 'price').locator('input').first().fill('19.90');
        await field(b, 'price').locator('input').first().blur();
        await field(a, 'loudness').locator('input[type=number]').fill('70');
        await field(a, 'loudness').locator('input[type=number]').blur();
        await field(b, 'startTime').locator('input[type=time]').fill('09:30');
        await field(a, 'size').getByText('Medium').click();
        await field(b, 'alignment').getByRole('radio', { name: 'Center' }).check({ force: true });
        await field(a, 'country').locator('select').selectOption({ label: 'Switzerland' });
        await writeLikeModal(b, ['fields', 'topics'], { value: [btoa('design'), btoa('code')].map((x) => `base64:${x}`) });
        await writeLikeModal(a, ['fields', 'badgeIcon'], { value: 'star' });
        await writeLikeModal(b, ['fields', 'people'], { value: [ids.users[1].id], props: { elements: [{ id: ids.users[1].id, label: ids.users[1].label, siteId: await siteOf(b), url: null }] } });
        await writeLikeModal(a, ['fields', 'images'], { value: [ids.assets[0].id], props: { elements: [{ id: ids.assets[0].id, label: ids.assets[0].label, siteId: await siteOf(a), url: null }] } });
        await settle(a, 1800);
        for (const handle of ['website', 'price', 'loudness', 'startTime', 'size', 'alignment', 'country', 'topics', 'badgeIcon', 'people', 'images']) {
            const r = await same(a, b, ['fields', handle]);
            const empty = r.a === 'null' || r.a === '[]' || r.a === undefined || r.a === '{"locale":"en","value":null}';
            check(r.equal && !empty, `${handle}: ${r.equal ? r.a : `A ${r.a} ≠ B ${r.b}`}`);
        }
        // Craft draws a chip after a request of its own (render-elements): wait for it, and say how long it took.
        const chipShows = async (page, handle, label) => {
            const start = Date.now();
            // The visible text of the field box (a chip's action menu holds hidden copies of the name).
            let ok = false;
            while (!ok && Date.now() - start < 8000) {
                ok = (await field(page, handle).innerText()).includes(label);
                if (!ok) await page.waitForTimeout(200);
            }
            return [ok, Date.now() - start];
        };
        const [peopleOk, peopleMs] = await chipShows(a, 'people', ids.users[1].label);
        check(peopleOk, `Users: A shows the chip that B chose (${peopleMs} ms)`);
        if (!peopleOk) {
            const dump = (page) => page.evaluate(() => JSON.stringify(window.CraftMultiplayer.session.form.read(['fields', 'people'])).slice(0, 600));
            console.log(`  A people: ${await dump(a)}\n  B people: ${await dump(b)}\n  A box text: ${JSON.stringify((await field(a, 'people').textContent()).replace(/\s+/g, ' ').slice(0, 400))}, visible: ${await field(a, 'people').isVisible()}`);
        }
        const [imagesOk, imagesMs] = await chipShows(b, 'images', ids.assets[0].label);
        check(imagesOk, `Assets: B shows the asset that A chose (${imagesMs} ms)`);

        // Link: A changes the URL while B changes the label, at the same time.
        const before = await valueOf(a, ['fields', 'website']);
        if (before?.value && typeof before.value === 'object') {
            await Promise.all([
                writeLikeModal(a, ['fields', 'website'], { value: { ...before.value, value: 'https://craftcms.com/docs' } }),
                writeLikeModal(b, ['fields', 'website'], { value: { ...before.value, label: 'Docs' } }),
            ]);
            await settle(a, 1200);
            const r = await same(a, b, ['fields', 'website']);
            check(r.equal && r.a.includes('/docs') && r.a.includes('Docs'), `Link: a concurrent URL and label change both stay: ${r.a}`);
        } else {
            check(false, `Link value has no parts: ${JSON.stringify(before)}`);
        }
    }

    if (section('table')) {
        await field(a, 'specs').getByText(/Add a row/i).click();
        await settle(a, 800);
        await field(b, 'specs').getByText(/Add a row/i).click();
        await settle(a, 1000);
        const rows = async (page) => ((await valueOf(page, ['fields', 'specs']))?.value ?? []).length;
        check((await rows(a)) === (await rows(b)) && (await rows(a)) >= 2, `Table: rows added on both screens arrive (${await rows(a)} / ${await rows(b)})`);
        // Different cells at the same time.
        const cell = (page, row, col) => field(page, 'specs').locator(`textarea[name="fields[specs][${row}][${col}]"]`);
        await Promise.all([
            (async () => {
                await cell(a, 0, 'col1').click();
                await a.keyboard.type('Weight', { delay: 25 });
            })(),
            (async () => {
                await cell(b, 1, 'col2').click();
                await b.keyboard.type('12 kg', { delay: 25 });
            })(),
        ]);
        // Wait until both screens agree (up to 8 s): one fixed wait is too short on a slow runner. The
        // message shows both values, so a lost keystroke and a late one look different.
        const tableStart = Date.now();
        let r;
        do {
            await settle(a, 300);
            r = await same(a, b, ['fields', 'specs']);
        } while (!(r.equal && r.a.includes('Weight') && r.a.includes('12 kg')) && Date.now() - tableStart < 8000);
        check(r.equal && r.a.includes('Weight') && r.a.includes('12 kg'), `Table: typing in different cells at the same time merges (${Date.now() - tableStart} ms): A ${r.a} / B ${r.b}`);
        check((await cell(b, 0, 'col1').inputValue()) === 'Weight', 'Table: B sees the cell that A typed');
    }

    if (section('hero')) {
        await textOf(a, ['fields', 'hero', 'fields', 'heroHeading']).click();
        await a.keyboard.type('Big news', { delay: 20 });
        await box(b, ['fields', 'hero', 'fields', 'heroDark']).locator('craft-switch-button').click();
        await settle(a, 1200);
        check((await textOf(b, ['fields', 'hero', 'fields', 'heroHeading']).inputValue()) === 'Big news', 'Content Block: the inner text arrives');
        const dark = await same(a, b, ['fields', 'hero', 'fields', 'heroDark']);
        check(dark.equal && dark.a === 'true', `Content Block: the inner switch arrives (${dark.a})`);
    }

    if (section('matrix')) {
        const before = await blockKeys(a);
        // Both type in different blocks at the same time.
        await Promise.all([
            (async () => {
                await blockText(a, before[0]).click();
                await caretTo(a, 'end');
                await a.keyboard.type(' (A)', { delay: 25 });
            })(),
            (async () => {
                await blockText(b, before[1]).click();
                await caretTo(b, 'end');
                await b.keyboard.type(' (B)', { delay: 25 });
            })(),
        ]);
        await settle(a, 1000);
        check((await blockText(b, before[0]).inputValue()) === 'First block (A)' && (await blockText(a, before[1]).inputValue()) === 'Second block (B)', 'Matrix: typing in two blocks at the same time arrives on both screens');

        // A adds a block; B sees it and types into it.
        await field(a, 'blocks').locator('craft-button', { hasText: 'New entry' }).last().click();
        await a.waitForFunction((n) => (window.CraftMultiplayer.session.form.read(['fields', 'blocks'])?.value?.sortOrder ?? []).length === n, before.length + 1, { timeout: 10000 }).catch(() => {});
        await settle(a, 2500);
        const afterAdd = await blockKeys(b);
        check(afterAdd.length === before.length + 1, `Matrix: B gets the block that A added (${before.length} → ${afterAdd.length})`);
        const added = afterAdd.find((uid) => !before.includes(uid));
        if (added) {
            await b.waitForFunction((uid) => !!document.querySelector(`[data-ui-control-path='${JSON.stringify(['fields', 'blocks', 'entries', uid, 'fields', 'blockText'])}'] input`), added, { timeout: 10000 }).catch(() => {});
            await blockText(b, added).click();
            await b.keyboard.type('Third, from B', { delay: 20 });
            await settle(a, 1200);
            check((await blockText(a, added).inputValue()) === 'Third, from B', 'Matrix: A sees what B typed in the new block');
        }

        // A block action: open the menu of block `index`, and click an item.
        const blockAction = async (page, index, item) => {
            await field(page, 'blocks').locator('craft-button[aria-label="Text block actions"]').nth(index).click();
            await page.locator('craft-action-item:visible', { hasText: item }).last().click();
        };

        // A disables the second block.
        await blockAction(a, 1, 'Disable');
        await settle(a, 2500);
        const enabled = async (page) => {
            const v = (await valueOf(page, ['fields', 'blocks']))?.value;
            return JSON.stringify((v?.sortOrder ?? []).map((uid) => v.entries[uid]?.enabled));
        };
        check((await enabled(a)) === (await enabled(b)) && (await enabled(b)).includes('false'), `Matrix: B sees the block that A disabled (${await enabled(b)})`);

        // B duplicates the first block.
        await blockAction(b, 0, 'Duplicate');
        await settle(b, 3000);
        const afterDuplicate = await blockKeys(a);
        check(afterDuplicate.length === afterAdd.length + 1 && JSON.stringify(afterDuplicate) === JSON.stringify(await blockKeys(b)), `Matrix: A gets the block that B duplicated (${afterAdd.length} → ${afterDuplicate.length})`);

        // B deletes the first block.
        await blockAction(b, 0, 'Delete');
        await settle(b, 2500);
        const afterDelete = await blockKeys(a);
        check(afterDelete.length === afterDuplicate.length - 1 && !afterDelete.includes(before[0]), `Matrix: A loses the block that B deleted (${afterDuplicate.length} → ${afterDelete.length})`);
        const order = async (page) => JSON.stringify(await blockKeys(page));
        check((await order(a)) === (await order(b)), 'Matrix: the block order is the same on both screens');

        // Structure changes at the same time. Each block's reorder menu has "Move down" and "Move up".
        const reorder = async (page, index, item) => {
            await field(page, 'blocks').locator('craft-reorder-button').nth(index).click();
            await page.locator('craft-action-item:visible', { hasText: item }).first().click();
        };
        // A moves the first block down, and B moves the last block up, at the same time.
        const [p, q, r] = await blockKeys(a);
        await Promise.all([reorder(a, 0, /down/i), reorder(b, 2, /up/i)]);
        await settle(a, 3000);
        const moved = await blockKeys(a);
        const at = (uid) => moved.indexOf(uid);
        check(
            (await order(a)) === (await order(b)) && moved.length === 3 && at(p) > at(q) && at(r) < moved.length - 1,
            `Matrix: two moves at the same time both stay (${[p, q, r].map((u) => u.slice(0, 4))} → ${moved.map((u) => u.slice(0, 4))})`,
        );

        // A adds a block while B moves one, at the same time.
        const beforeAdd = await blockKeys(a);
        await Promise.all([
            (async () => {
                const button = field(a, 'blocks').locator('craft-button', { hasText: 'New entry' }).last();
                await scrollTo(button);
                await button.click();
            })(),
            reorder(b, 1, /up/i),
        ]);
        // Wait until both screens agree (up to 10 s): a new block makes a provisional draft on the server
        // first, which one fixed wait does not cover on a slow runner.
        const movedByB = beforeAdd[1];
        const addStart = Date.now();
        let afterBoth;
        let orders;
        let addOk = false;
        while (!addOk && Date.now() - addStart < 10000) {
            await settle(a, 400);
            afterBoth = await blockKeys(a);
            orders = [await order(a), await order(b)];
            addOk = orders[0] === orders[1] && afterBoth.length === beforeAdd.length + 1 && afterBoth.indexOf(movedByB) < afterBoth.indexOf(beforeAdd[0]);
        }
        check(
            addOk,
            `Matrix: an add and a move at the same time both stay (${beforeAdd.length} → ${afterBoth.length}, B's block above the old first; ${Date.now() - addStart} ms; A ${orders[0]} / B ${orders[1]})`,
        );
        const uniqueKeys = new Set(afterBoth);
        check(uniqueKeys.size === afterBoth.length, 'Matrix: no block is there twice');
    }

    if (section('cards')) {
        const cardIds = (page) => page.evaluate(() => window.CraftMultiplayer.session.form.read(['fields', 'cards'])?.value ?? []);
        const before = await cardIds(b);
        const button = field(a, 'cards').locator('craft-button', { hasText: 'New entry' }).last();
        await scrollTo(button);
        await button.click({ force: true });
        // Craft opens the new entry in a slideout. Give it a text, and create it.
        const slideout = a.locator('form.slideout-screen').last();
        await slideout.waitFor({ timeout: 10000 });
        await slideout.locator('input[name="fields[blockText]"]').fill('Card from A');
        await slideout.locator('craft-button[type=submit]').click();
        await a.locator('.cp-slideout-shade.is-visible').waitFor({ state: 'detached', timeout: 10000 }).catch(() => {});
        if (await a.locator('.cp-slideout-shade.is-visible').count()) {
            console.log('  The slideout is still open. Closing it.');
            await a.keyboard.press('Escape');
        }
        await settle(a, 3000);
        if (process.env.DEBUG) {
            const trace = (page) => page.evaluate(() => ({ y: window.CraftMultiplayer.session.doc.getMap('form-structure').get('["fields","cards"]'), ids: window.CraftMultiplayer.session.form.read(['fields', 'cards'])?.value }));
            console.log('  A', JSON.stringify(await trace(a)));
            console.log('  B', JSON.stringify(await trace(b)));
            await settle(a, 4000);
            console.log('  B later', JSON.stringify(await trace(b)));
        }
        const afterA = await cardIds(a);
        const afterB = await cardIds(b);
        check(afterA.length === before.length + 1, `Cards: A has the new card (${before.length} → ${afterA.length})`);
        check(JSON.stringify(afterA) === JSON.stringify(afterB), `Cards: B reloads the list and shows it (${afterB.length})`);
    }

    await textOf(a, ['fields', 'email']).click();
    // Marks are drawn only for fields in view.
    await scrollTo(textOf(b, ['fields', 'email']));
    await settle(b);
    const marks = await b.evaluate(() => [...document.querySelectorAll('.mp-field-mark')].map((m) => [m.dataset.path, m.querySelector('.mp-field-name')?.textContent, m.querySelector('.mp-field-name')?.checkVisibility()]));
    check(marks.some(([path, name, visible]) => path === '["fields","email"]' && name === USER_A && visible), `Presence on the More fields tab: B sees A in Email (${JSON.stringify(marks)})`);
    if (SCREENSHOT) await b.screenshot({ path: SCREENSHOT, fullPage: true });

    await settle(a, 1500);
    const ua = await unequal(a);
    const ub = await unequal(b);
    if (process.env.DEBUG) {
        for (const [page, list] of [[a, ua], [b, ub]]) {
            for (const key of list) {
                console.log(`  differs on ${page === a ? 'A' : 'B'}: ${key}`, await page.evaluate((k) => {
                    const s = window.CraftMultiplayer.session;
                    const path = JSON.parse(k);
                    const leaves = {};
                    for (const [name, v] of s.doc.getMap('form-values')) if (name.startsWith(k + '\u001f')) leaves[name.slice(k.length + 1)] = v;
                    return JSON.stringify({ form: s.form.read(path), yjs: leaves }).slice(0, 1500);
                }, key));
            }
        }
    }
    check(ua.length === 0 && ub.length === 0, `All forms equal Yjs at the end (${[...ua, ...ub].join(' ')})`);

    // A late joiner gets everything.
    const c = await open(browser, USER_A);
    await settle(c, 2000);
    const diffs = [];
    for (const f of (await status(a)).form) {
        const path = JSON.parse(f.key);
        const r = await same(a, c, path);
        if (!r.equal && f.kind !== 'cards') diffs.push(`${f.key}: ${r.a} ≠ ${r.b}`);
        if (!r.equal && process.env.DEBUG) console.log(`  late joiner differs in ${f.key}:\n    A ${r.a}\n    C ${r.b}`);
    }
    check(diffs.length === 0, `A late joiner has the same values as A (${diffs.slice(0, 4).join(' | ')})`);

    if (process.env.SAVED_CHECK) {
        await settle(a, 6000);
        const saved = fixture(process.env.SAVED_CHECK);
        console.log(`  stored: ${JSON.stringify(saved)}`);
        const expect = {
            email: (v) => v === 'team@example.com',
            // Craft returns a Markdown field as HTML.
            notesMd: (v) => v?.includes('three') && v?.includes('Intro'),
            website: (v) => String(v).includes('craftcms.com'),
            price: (v) => String(v).includes('1990') || String(v).includes('19.9'),
            loudness: (v) => Number(v) === 70,
            size: (v) => v === 'medium',
            country: (v) => v === 'CH',
            topics: (v) => JSON.stringify(v) === '["design","code"]',
            people: (v) => JSON.stringify(v) === JSON.stringify([ids.users[1].id]),
            images: (v) => JSON.stringify(v) === JSON.stringify([ids.assets[0].id]),
            hero: (v) => v?.heroHeading === 'Big news' && v?.heroDark === true,
        };
        const sectionOf = { email: 'text', notesMd: 'text', hero: 'hero' };
        for (const [name, test] of Object.entries(expect)) if (saved[name] !== undefined && section(sectionOf[name] ?? 'values')) check(test(saved[name]), `Stored ${name}: ${JSON.stringify(saved[name])}`);
    }
} finally {
    await browser.close();
}

console.log(failures.length ? `${failures.length} checks failed.` : 'All checks passed.');
process.exit(failures.length ? 1 : 0);
