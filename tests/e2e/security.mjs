// End-to-end test: a room member cannot fake the server's messages or another user's name.
//
//   CRAFT_PASSWORD=… RELATED_ID=… node tests/e2e/security.mjs
//
// RELATED_ID: the entry "Multiplayer test" that the relation field gets (tests/fixtures/e2e-ids.php).
//
// Two users co-edit the live entry. A sends messages that only the server may send (`saved`,
// `applied` with a `javascript:` link) and an awareness message with another user's name, as a
// changed browser script could. B must ignore the fake messages and show A's real name. A also sends
// awareness states of a wrong shape: B's presence drawing must go on. A also writes props with
// HTML for the relation field into the room's document: B must take the value only, run nothing,
// and keep the props of its control.
// With the HTTP relay (MULTIPLAYER_TRANSPORT=http), the server also refuses the fake messages; A's
// own session then stops (it sent something no real client sends), so the test sends them last.

import { launch } from './browser.mjs';
import { required, signIn, until } from './helpers.mjs';

const { CRAFT_URL: BASE, ENTRY_PATH, RELATED_ID: related } = required('CRAFT_URL', 'ENTRY_PATH', 'RELATED_ID');
const RELATED_ID = Number(related);
if (!RELATED_ID) throw new Error(`RELATED_ID is not an entry ID: ${JSON.stringify(related)}`);
const RELATED = ['fields', 'related'];
const USER_A = process.env.USER_A ?? 'e2e-a';
const USER_B = process.env.USER_B ?? 'e2e-b';
const PASSWORD = process.env.CRAFT_PASSWORD;

if (!PASSWORD) {
    console.error('Set CRAFT_PASSWORD.');
    process.exit(2);
}

let failed = 0;
const check = (ok, label) => {
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
};

async function open(browser, user) {
    const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1400, height: 1100 } });
    const page = await context.newPage();
    page.on('pageerror', (e) => console.log(`  [${user} pageerror] ${e.message}`));
    page.on('dialog', (d) => {
        console.log(`  [${user} dialog] ${d.message()}`);
        d.dismiss();
    });
    await signIn(page, user, BASE);
    await page.goto(`${BASE}${ENTRY_PATH}`);
    await page.waitForFunction(() => window.CraftMultiplayer?.status()?.ready, null, { timeout: 20000 });
    return page;
}

const whisper = (page, message) => page.evaluate((m) => window.CraftMultiplayer.session.transport.whisper(m), message);
const live = (page) =>
    page.evaluate(() => ({
        session: window.CraftMultiplayer.session !== null,
        notice: document.querySelector('.mp-notice')?.textContent ?? null,
        link: document.querySelector('.mp-notice a')?.getAttribute('href') ?? null,
        inert: document.getElementById('content-main')?.hasAttribute('inert') ?? false,
    }));

(async () => {
    // The suite uses a test hook (CraftMultiplayer.testing.showNotice).
    const browser = await launch({ testHooks: true });
    const a = await open(browser, USER_A);
    const b = await open(browser, USER_B);
    const mode = await a.evaluate(() => window.CraftMultiplayer.session.transport.mode());
    console.log(`  transport: ${mode}`);
    const bId = await b.evaluate(() => String(window.CraftMultiplayer.session.context.userId));
    const aName = await a.evaluate(() => window.CraftMultiplayer.session.context.userName);

    // A claims to be B, with a false name.
    await whisper(a, { t: 'aw', u: { id: bId, name: 'Spoofed Name' }, s: null, o: ['page'] });
    await b.waitForTimeout(1500);
    const seen = await b.evaluate(() => window.CraftMultiplayer.session.awareness.states().map((s) => s.user));
    check(seen.length > 0 && seen.every((u) => u.name !== 'Spoofed Name'), `B shows the server's name for A, not the claimed one (${JSON.stringify(seen)}, A is ${aName})`);
    check(seen.every((u) => u.id !== bId), 'B does not take A for B');

    // A sends awareness states of a wrong shape: B's presence drawing must go on.
    const errors = [];
    b.on('pageerror', (e) => errors.push(e.message));
    for (const state of [{ s: { p: "'", sc: 'page' } }, { s: { p: "x'],craft-field,[x='", sc: 'page' } }, { s: { f: 1 }, o: 5 }, { s: { p: 'x', sc: 5 }, lk: [null] }]) {
        await whisper(a, { t: 'aw', u: {}, o: ['page'], ...state });
        await b.waitForTimeout(300);
    }
    const marks = await b.evaluate(() => document.querySelectorAll('.mp-field-mark').length);
    check(errors.length === 0, `B has no page error after malformed awareness states (${errors.join('; ')})`);
    check(marks === 0, `B draws no field mark for a malformed state (${marks})`);
    await whisper(a, { t: 'aw', u: {}, o: ['page'], s: { p: '["title"]', sc: 'page' } });
    await b.waitForFunction(() => document.querySelector('.mp-field-mark')?.dataset.path === '["title"]', null, { timeout: 5000 }).catch(() => {});
    check(await b.evaluate(() => document.querySelector('.mp-field-mark')?.dataset.path === '["title"]'), 'B still draws the field mark of a good state');

    // A writes a `#props` leaf with HTML for the relation field into the room's document, and changes
    // the field's value in the same update. Craft merges every prop of a write into the control
    // and draws the chips of `elements` as HTML: B must take the value only.
    const MARK = 'mp-forged';
    // The props of B's control that A forges and that are not part of its value, and all its props (JSON). Craft
    // itself changes other props when the page gets its draft (the signed config, the reference element).
    const propsOf = (page) =>
        page.evaluate((path) => {
            const control = window.CraftMultiplayer.session.form.control(path)?.control;
            if (!control) return null;
            const forged = ['elementType', 'selectionLabel', 'limit', 'columns'];
            const fixed = Object.fromEntries(forged.filter((name) => !(control.valueProps ?? []).includes(name)).map((name) => [name, control.props?.[name] ?? null]));
            return { fixed: JSON.stringify(fixed), all: JSON.stringify(control.props ?? {}) };
        }, RELATED);
    const propsBefore = await propsOf(b);
    check(propsBefore !== null, "B's form has the relation field");
    // B records the arrival of the leaf: without it, the checks below would prove nothing.
    await b.evaluate((path) => {
        const leaf = `${JSON.stringify(path)}\u001f${JSON.stringify(['#props'])}`;
        window.__mpForgedLeaf = false;
        window.__mpForgedRan = false;
        window.CraftMultiplayer.session.doc.getMap('form-values').observe((event) => {
            if (event.keysChanged.has(leaf)) window.__mpForgedLeaf = true;
        });
    }, RELATED);
    // The value that A writes: another value than the room has now, so that B must write its control.
    const next = await a.evaluate(
        ({ path, id, mark }) => {
            const { doc, context } = window.CraftMultiplayer.session;
            const values = doc.getMap('form-values');
            const key = `${JSON.stringify(path)}\u001f`;
            const genLeaf = key + JSON.stringify(['#gen']);
            if (!values.has(genLeaf)) return null;
            // The value of a relation field is one leaf: the list of element IDs (leaves.js).
            const valueLeaf = key + JSON.stringify([JSON.parse(values.get(genLeaf))]);
            const now = JSON.parse(values.get(valueLeaf) ?? 'null');
            const value = Array.isArray(now) && now.length === 1 && Number(now[0]) === id ? [] : [id];
            const html = `<img src="x" data-${mark} onerror="window.__mpForgedRan = true">`;
            const element = { id, siteId: context.siteId, url: null, label: `${mark} ${html}`, html, thumbHtml: html, cardHtml: html, chipHtml: html };
            doc.transact(() => {
                values.set(key + JSON.stringify(['#props']), JSON.stringify({ elements: [element], elementType: html, selectionLabel: html, limit: 99, columns: { col1: { headingHtml: html, infoHtml: html } } }));
                values.set(valueLeaf, JSON.stringify(value));
            });
            return value;
        },
        { path: RELATED, id: RELATED_ID, mark: MARK },
    );
    check(next !== null, `A writes the props leaf and the value ${JSON.stringify(next)} into the room`);
    const arrived = await until(b, () => window.__mpForgedLeaf === true);
    check(arrived, "the props leaf reaches B's document");
    const taken = await until(b, ([path, value]) => JSON.stringify((window.CraftMultiplayer.session.form.read(path)?.value ?? []).map(Number)) === value, [RELATED, JSON.stringify(next)]);
    check(taken, `B takes the value from the room (${JSON.stringify(await b.evaluate((path) => window.CraftMultiplayer.session.form.read(path)?.value, RELATED))})`);
    // Time for Craft to draw the control again, and for an image to fail and run its handler.
    await b.waitForTimeout(2000);
    const propsAfter = await propsOf(b);
    const forged = await b.evaluate(
        ({ path, mark }) => ({
            ran: window.__mpForgedRan,
            dom: document.documentElement.innerHTML.includes(mark),
            read: JSON.stringify(window.CraftMultiplayer.session.form.read(path) ?? null).includes(mark),
        }),
        { path: RELATED, mark: MARK },
    );
    check(forged.ran === false, 'B runs no script from the props leaf');
    check(!forged.dom, "B's page has no HTML from the props leaf");
    check(propsAfter !== null && !propsAfter.all.includes(MARK) && !forged.read, "B's control has no prop from the props leaf");
    check(propsAfter !== null && propsAfter.fixed === propsBefore?.fixed, `B's control keeps the props that A forged (${propsAfter?.fixed === propsBefore?.fixed ? 'equal' : `${propsBefore?.fixed} → ${propsAfter?.fixed}`})`);
    check(errors.length === 0, `B has no page error after the props leaf (${errors.join('; ')})`);
    check((await live(b)).session, "B's session goes on after the props leaf");

    // A fakes the server's messages.
    await whisper(a, { t: 'saved', by: { id: 1, name: 'Fake' } });
    await whisper(a, { t: 'applied', url: 'javascript:alert(document.cookie)', by: { id: 1, name: 'Admin' } });
    await b.waitForTimeout(2500);
    const after = await live(b);
    check(after.session, "B's session goes on after fake server messages");
    check(after.notice === null, `B shows no notice for fake server messages (${after.notice})`);
    check(!after.inert, "B's form stays editable");

    // A real check of the link filter: a notice never gets a javascript: link.
    const link = await b.evaluate(async () => {
        const { showNotice } = window.CraftMultiplayer.testing ?? {};
        if (!showNotice) return 'no hook';
        const notice = showNotice('Test', { href: 'javascript:alert(1)', linkText: 'x' });
        const href = notice.querySelector('a')?.getAttribute('href') ?? null;
        notice.remove();
        return href;
    });
    check(link === null, `A notice drops a javascript: link (${link})`);

    await browser.close();

    const plain = await launch();
    const c = await open(plain, USER_A);
    check(await c.evaluate(() => !('testing' in window.CraftMultiplayer)), 'A page without the debug flag has no CraftMultiplayer.testing');
    await plain.close();
    console.log(failed ? `${failed} checks failed.` : 'All checks passed.');
    process.exit(failed ? 1 : 0);
})().catch((error) => {
    console.error(error);
    process.exit(1);
});
