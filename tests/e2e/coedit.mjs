// End-to-end test: two users co-edit one shared draft in the real Craft 6 control panel.
//
//   tests/run.sh draft coedit.mjs     (or: tests/run.sh live coedit.mjs)
//   CRAFT_PASSWORD=… CRAFT_URL=… DRAFT_PATH=… node tests/e2e/coedit.mjs
//
// Use a draft that only this test uses: the test resets nothing, but it types into the draft.
// It stops when it finds other users in the room.
//
// Needs: Reverb running, users USER_A and USER_B (default e2e-a, e2e-b) with the same password,
// and a shared (not provisional) draft with a CKEditor field `richBody`.
// Optional: SAVED_CHECK='ddev exec php artisan tinker --execute=…' prints the stored field value.

import { launch } from './browser.mjs';
import { fixture, required, signIn } from './helpers.mjs';

const { CRAFT_URL: BASE, DRAFT_PATH } = required('CRAFT_URL', 'DRAFT_PATH');
const USER_A = process.env.USER_A ?? 'e2e-a';
const USER_B = process.env.USER_B ?? 'e2e-b';
// A user who may view but not save the draft. The room must refuse this user.
const VIEWER = process.env.VIEWER ?? 'e2e-viewer';
const SCREENSHOT = process.env.SCREENSHOT;
const PASSWORD = process.env.CRAFT_PASSWORD;
const FIELD = process.env.FIELD ?? 'fields.richBody';

if (!PASSWORD) {
    console.error('Set CRAFT_PASSWORD.');
    process.exit(2);
}

const failures = [];
const check = (ok, message) => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${message}`);
    if (!ok) failures.push(message);
};

async function open(browser, user, { room = true } = {}) {
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await context.newPage();
    if (process.env.LOG_SAVES) {
        page.on('request', (r) => {
            if (r.url().includes('save-draft')) {
                const body = r.postData() ?? '';
                console.log(`  [${user} save-draft] ${body.length} bytes, lorem×${body.split('lorem ipsum').length - 1}, BBB=${body.includes('BBB')}`);
            }
        });
    }
    page.on('console', (m) => {
        if (m.text().includes('[multiplayer]') || m.type() === 'error') console.log(`  [${user} console.${m.type()}] ${m.text()}`);
    });
    await signIn(page, user, BASE);
    await page.goto(`${BASE}${DRAFT_PATH}`);
    if (!room) return page;
    await page.waitForFunction(
        (field) => {
            const s = window.CraftMultiplayer?.status();
            return s?.ready && s.fields.some((f) => f.field === field);
        },
        FIELD,
        { timeout: 20000 },
    );
    return page;
}

/** Runs a function with the bound CKEditor instance of FIELD. */
const withEditor = (page, fn, arg) =>
    page.evaluate(
        ({ field, fnSource, arg }) => {
            const entry = [...window.CraftMultiplayer.session.bindings.values()].find((b) => b.field === field);
            return new Function('editor', 'arg', `return (${fnSource})(editor, arg);`)(entry.editor, arg);
        },
        { field: FIELD, fnSource: fn.toString(), arg },
    );

const getData = (page) => withEditor(page, (editor) => editor.getData());
const status = (page) => page.evaluate(() => window.CraftMultiplayer.status());

/** Appends text at the end of block `index`, through the CKEditor model like a user would. */
const appendToBlock = (page, index, text) =>
    withEditor(
        page,
        (editor, { index, text }) => {
            editor.model.change((writer) => {
                const block = editor.model.document.getRoot().getChild(index);
                writer.insertText(text, writer.createPositionAt(block, 'end'));
            });
        },
        { index, text },
    );

// SLOW multiplies the fixed waits, for a slow machine or transport (CI with the HTTP relay: 2).
const settle = (page, ms = 800) => page.waitForTimeout(ms * Number(process.env.SLOW || 1));

/** Focuses the editor and selects offsets [start, end] in block `index`, like a user would with the mouse. */
const select = (page, index, start, end = start) =>
    withEditor(
        page,
        (editor, { index, start, end }) => {
            editor.editing.view.focus();
            editor.model.change((writer) => {
                const block = editor.model.document.getRoot().getChild(index);
                writer.setSelection(writer.createRange(writer.createPositionAt(block, start), writer.createPositionAt(block, end)));
            });
        },
        { index, start, end },
    );

/** Remote carets drawn on a page: user ID, name tag and position. */
const carets = (page) =>
    page.evaluate(() =>
        [...document.querySelectorAll('.mp-caret')].map((c) => {
            const r = c.getBoundingClientRect();
            return { user: c.dataset.user, name: c.textContent, left: r.left, top: r.top, height: r.height };
        }),
    );
const selections = (page) => page.evaluate(() => document.querySelectorAll('.mp-selection').length);
const bar = (page) =>
    page.evaluate(() => {
        const el = document.querySelector('.mp-bar');
        return el ? { tone: el.dataset.tone, text: el.textContent, avatars: el.querySelectorAll('.mp-bar__avatar').length } : null;
    });

const browser = await launch();
try {
    const a = await open(browser, USER_A);
    // Never type into a room where real people work.
    const strangers = (await status(a)).members.filter((m) => ![USER_A, USER_B, VIEWER].includes(m.name));
    if (strangers.length) {
        console.error(`Other users are in this draft room: ${strangers.map((m) => m.name).join(', ')}. Use another draft (DRAFT_PATH).`);
        process.exit(3);
    }
    const before = await getData(a);
    const sa = await status(a);
    console.log(`A: client ${sa.clientId}, seed=${sa.seed}, members=${sa.members.map((m) => m.name).join(', ')}`);

    const b = await open(browser, USER_B);
    const sb = await status(b);
    console.log(`B: client ${sb.clientId}, seed=${sb.seed}, members=${sb.members.map((m) => m.name).join(', ')}`);
    await settle(a);

    check(sb.seed === false, 'B joined an existing room and did not seed');
    check((await getData(b)) === before, 'B shows the same content as A after joining (no doubled content)');
    check((await status(a)).members.length === 2, 'A sees two members in the room');

    const barA = await bar(a);
    check(barA?.tone === 'live' && barA.text.includes(USER_B) && barA.avatars === 2, `A's presence bar shows "${barA?.text}" with ${barA?.avatars} avatars`);

    // A selects a word: B sees A's caret with A's name, and the selection highlight.
    await select(a, 1, 0, 5);
    await settle(b);
    let seen = await carets(b);
    check(seen.length === 1 && seen[0].name === USER_A && seen[0].height > 0, `B sees A's caret with the name tag (${JSON.stringify(seen.map((c) => c.name))})`);
    check((await selections(b)) > 0, 'B sees A\'s selection highlight');
    check((await carets(a)).length === 0, 'A does not see a caret of its own');

    // A puts the caret in the middle of the block. B types before it: A's caret moves with the text.
    await select(a, 1, 10);
    await settle(b);
    const caretBefore = (await carets(b))[0];
    await withEditor(b, (editor) => editor.model.change((w) => w.insertText('XXXXXXXXXX', w.createPositionAt(editor.model.document.getRoot().getChild(1), 0))));
    await settle(b);
    const caretAfter = (await carets(b))[0];
    check(caretBefore && caretAfter && caretAfter.left > caretBefore.left + 20, `A's caret moves right when B types before it (${caretBefore?.left.toFixed(0)} → ${caretAfter?.left.toFixed(0)} px)`);
    await select(b, 1, 3, 12);
    await settle(a);
    check((await carets(a)).some((c) => c.name === USER_B), 'A sees B\'s caret');
    if (SCREENSHOT) {
        await b.screenshot({ path: SCREENSHOT });
        console.log(`  screenshot of B's view: ${SCREENSHOT}`);
    }
    await withEditor(b, (editor) => editor.model.change((w) => w.remove(w.createRange(w.createPositionAt(editor.model.document.getRoot().getChild(1), 0), w.createPositionAt(editor.model.document.getRoot().getChild(1), 10)))));
    await settle(a);

    // Concurrent edits in different blocks of the same field.
    await Promise.all([appendToBlock(a, 1, ' AAA'), appendToBlock(b, 2, ' BBB')]);
    await settle(a);
    const [da, db] = [await getData(a), await getData(b)];
    check(da === db, 'A and B converge after concurrent edits in different blocks');
    check(da.includes('AAA') && da.includes('BBB'), 'Both edits are present');

    await Promise.all([appendToBlock(a, 1, ' [a1]'), appendToBlock(b, 1, ' [b1]')]);
    await settle(a);
    const [ea, eb] = [await getData(a), await getData(b)];
    check(ea === eb, 'A and B converge after concurrent edits at the same position');
    check(ea.includes('[a1]') && ea.includes('[b1]'), 'Both same-position edits are present');

    // Undo reverts only the user's own changes, with real key presses.
    const can = (page, name) => withEditor(page, (editor, name) => editor.commands.get(name).isEnabled, name);
    await select(a, 1, 'end');
    await a.keyboard.type(' undo-a');
    await select(b, 2, 'end');
    await b.keyboard.type(' keep-b');
    await settle(a, 700);
    check(await can(a, 'undo'), 'A can undo after typing');
    await a.keyboard.press('ControlOrMeta+z');
    await settle(a);
    let ua = await getData(a);
    check(!ua.includes('undo-a') && ua.includes('keep-b') && ua === (await getData(b)), 'Ctrl/Cmd+Z in A removes only A\'s typing, on both screens');
    check(await can(a, 'redo'), 'A can redo');
    await withEditor(a, (editor) => editor.execute('redo'));
    await settle(a);
    ua = await getData(a);
    check(ua.includes('undo-a') && ua.includes('keep-b') && ua === (await getData(b)), 'Redo in A brings A\'s typing back');
    await b.keyboard.press('ControlOrMeta+z');
    await settle(a);
    ua = await getData(a);
    check(ua.includes('undo-a') && !ua.includes('keep-b') && ua === (await getData(b)), 'Ctrl/Cmd+Z in B removes only B\'s typing');
    // B undoes all its steps: every change of B goes, every change of A stays.
    let steps = 0;
    while ((await can(b, 'undo')) && steps < 50) {
        await withEditor(b, (editor) => editor.execute('undo'));
        steps++;
    }
    await settle(a);
    ua = await getData(a);
    check(
        ['AAA', '[a1]', 'undo-a'].every((m) => ua.includes(m)) && !['BBB', '[b1]', 'XXXXXXXXXX'].some((m) => ua.includes(m)) && ua === (await getData(b)),
        `B undoes all its ${steps} steps: A's text stays, B's text goes`,
    );
    while (await can(b, 'redo')) await withEditor(b, (editor) => editor.execute('redo'));
    await settle(a);
    ua = await getData(a);
    // keep-b comes back too: B's first Ctrl/Cmd+Z put it on B's redo stack.
    check(['AAA', '[a1]', 'undo-a', 'BBB', '[b1]', 'keep-b'].every((m) => ua.includes(m)) && ua === (await getData(b)), 'B redoes all its steps');

    // A large paste goes out in several whisper chunks.
    const big = ' ' + 'lorem ipsum '.repeat(2000);
    await appendToBlock(a, 2, big);
    await settle(a, 1500);
    const count = (html) => html.split('lorem ipsum').length - 1;
    const [la, lb] = [count(await getData(a)), count(await getData(b))];
    check(la === 2000 && lb === 2000, `A large edit (${big.length} chars) arrives in full (A has ${la}, B has ${lb} of 2000 repeats)`);

    const mismatches = [...(await status(a)).fields, ...(await status(b)).fields].flatMap((f) => f.mismatches);
    check(mismatches.length === 0, `Editor models equal their Yjs documents (${mismatches.length} mismatches)`);

    // A third client joins late and gets the merged state.
    const c = await open(browser, USER_A);
    c.on('console', (m) => m.text().includes('built again') && console.log('  [C] rebuild warning'));
    await settle(c);
    check((await getData(c)) === (await getData(a)), 'A late joiner gets the merged state');
    check((await carets(c)).length >= 1, 'A late joiner sees the carets of the others at once');

    // A user who may only view the draft never edits with the room. Craft shows them either a read-only
    // page (then the plugin opens no room) or the form (then the server refuses the join).
    const v = await open(browser, VIEWER, { room: false });
    await v.waitForTimeout(3000);
    const viewerState = await v.evaluate(() => ({
        readOnly: history.state?.page?.props?.readOnly ?? null,
        session: window.CraftMultiplayer?.session != null,
        bar: document.querySelector('.mp-bar')?.textContent?.trim() ?? null,
    }));
    const readOnlyPage = viewerState.readOnly === true && !viewerState.session && viewerState.bar === null;
    const refused = /cannot join|permission to co-edit/.test(viewerState.bar ?? '');
    check(readOnlyPage || refused, `The view-only user does not edit with the room (${JSON.stringify(viewerState)})`);
    check(!(await status(a)).members.some((m) => m.name === VIEWER), 'The view-only user is not a member of the room');
    await v.context().close();

    // Nested content: a table and a block quote, edited by three clients (A, B and the late joiner C).
    const tableShape = (page) =>
        withEditor(page, (editor) => {
            const table = [...editor.model.document.getRoot().getChildren()].find((n) => n.name === 'table');
            return table ? [...table.getChildren()].filter((r) => r.name === 'tableRow').map((r) => r.childCount) : null;
        });
    const inCell = (page, row, column, text) =>
        withEditor(
            page,
            (editor, { row, column, text }) => {
                const table = [...editor.model.document.getRoot().getChildren()].find((n) => n.name === 'table');
                const paragraph = table.getChild(row).getChild(column).getChild(0);
                editor.model.change((w) => w.setSelection(w.createPositionAt(paragraph, 'end')));
                if (text) editor.execute('insertText', { text });
            },
            { row, column, text },
        );
    await select(a, 0, 'end');
    await withEditor(a, (editor) => editor.execute('insertTable', { rows: 2, columns: 2 }));
    await settle(a);
    check(JSON.stringify(await tableShape(b)) === '[2,2]' && JSON.stringify(await tableShape(c)) === '[2,2]', 'B and C see the 2×2 table that A inserted');
    await Promise.all([inCell(a, 0, 0, 'cell-a'), inCell(b, 1, 1, 'cell-b')]);
    // Wait until the three editors agree (up to 8 s): three clients on the HTTP relay need more than one
    // fixed wait on a slow machine.
    const cellsStart = Date.now();
    let ta;
    let cellsSame = false;
    while (!cellsSame && Date.now() - cellsStart < 8000) {
        await settle(a, 300);
        ta = await getData(a);
        cellsSame = ta.includes('cell-a') && ta.includes('cell-b') && ta === (await getData(b)) && ta === (await getData(c));
    }
    check(cellsSame, `A and B type in different cells at the same time (${Date.now() - cellsStart} ms)`);

    // A adds a column while B adds a row, at the same time.
    await inCell(a, 0, 0);
    await inCell(b, 1, 0);
    await Promise.all([
        withEditor(a, (editor) => editor.execute('insertTableColumnRight')),
        withEditor(b, (editor) => editor.execute('insertTableRowBelow')),
    ]);
    await settle(a, 1500);
    const shapes = [await tableShape(a), await tableShape(b), await tableShape(c)].map((x) => JSON.stringify(x));
    check(shapes.every((x) => x === shapes[0]) && JSON.parse(shapes[0]).every((n, _, all) => n === all[0]), `The table stays the same and rectangular on all screens after a concurrent row and column: ${shapes.join(' ')}`);
    ta = await getData(a);
    check(ta === (await getData(b)) && ta === (await getData(c)), 'A, B and C show the same content after the table edits');

    // A block quote around block 1.
    await select(b, 1, 2);
    await withEditor(b, (editor) => editor.execute('blockQuote'));
    // On the relay, a table post-fix can still arrive here: wait until the three screens agree.
    let quoted = [];
    const quoteDeadline = Date.now() + 10000 * Number(process.env.SLOW || 1);
    do {
        await settle(a, 400);
        quoted = [await getData(a), await getData(b), await getData(c)];
    } while (!(/<blockquote>/.test(quoted[0]) && quoted.every((x) => x === quoted[0])) && Date.now() < quoteDeadline);
    ta = quoted[0];
    const quoteSame = /<blockquote>/.test(ta) && quoted.every((x) => x === ta);
    check(quoteSame, 'A block quote from B arrives on all screens');
    if (!quoteSame) console.log(`  A: ${quoted[0].slice(0, 400)}\n  B: ${quoted[1].slice(0, 400)}\n  C: ${quoted[2].slice(0, 400)}`);
    const nestedMismatches = [...(await status(a)).fields, ...(await status(b)).fields, ...(await status(c)).fields].flatMap((f) => f.mismatches);
    check(nestedMismatches.length === 0, `Editor models equal their Yjs documents after nested edits (${nestedMismatches.length} mismatches)`);
    const leaders = [await status(a), await status(b), await status(c)].filter((x) => x.leader).length;
    check(leaders === 1, `Exactly one client is the leader (${leaders})`);

    // A hidden tab does not lead: Chrome runs its timers once a minute, so its post-fix would come
    // late and the others would write their own. Hide the leader tab; the two others add a row and a
    // column at the same time. Only one post-fix may be written: the table grows by one row and one column.
    const setHidden = (page, hidden) =>
        page.evaluate((hidden) => {
            Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
            document.dispatchEvent(new Event('visibilitychange'));
        }, hidden);
    const clients = [a, b, c];
    const statuses = await Promise.all(clients.map(status));
    const hiddenLeader = clients[statuses.findIndex((x) => x.leader)];
    const [first, second] = clients.filter((page) => page !== hiddenLeader);
    await setHidden(hiddenLeader, true);
    await settle(a, 1000);
    const leadersHidden = await Promise.all(clients.map(status));
    check(
        leadersHidden.filter((x) => x.leader).length === 1 && !leadersHidden[clients.indexOf(hiddenLeader)].leader,
        'The hidden leader tab steps down, and exactly one visible client leads',
    );
    const shapeBefore = await tableShape(a);
    await inCell(first, 0, 0);
    await inCell(second, 1, 0);
    await Promise.all([
        withEditor(first, (editor) => editor.execute('insertTableColumnRight')),
        withEditor(second, (editor) => editor.execute('insertTableRowBelow')),
    ]);
    let hiddenShapes = [];
    const hiddenDeadline = Date.now() + 10000 * Number(process.env.SLOW || 1);
    do {
        await settle(a, 400);
        hiddenShapes = (await Promise.all(clients.map(tableShape))).map((x) => JSON.stringify(x));
    } while (!hiddenShapes.every((x) => x === hiddenShapes[0]) && Date.now() < hiddenDeadline);
    const expectedShape = JSON.stringify(Array(shapeBefore.length + 1).fill(shapeBefore[0] + 1));
    check(
        hiddenShapes.every((x) => x === expectedShape),
        `With a hidden leader tab, a concurrent row and column give one post-fix: ${hiddenShapes.join(' ')} (expected ${expectedShape})`,
    );
    await setHidden(hiddenLeader, false);
    await settle(a, 1000);
    check((await status(hiddenLeader)).leader, 'The tab that is visible again leads again');

    if (process.env.SAVED_CHECK) {
        // Give Craft's autosave time to post the merged content.
        await settle(a, 6000);
        const saved = fixture(process.env.SAVED_CHECK).body;
        const repeats = saved.split('lorem ipsum').length - 1;
        check(
            ['AAA', 'BBB', '[a1]', '[b1]'].every((mark) => saved.includes(mark)) && repeats === 2000,
            `The saved draft has all edits (${repeats} of 2000 repeats)`,
        );
    }
} finally {
    await browser.close();
}

console.log(failures.length ? `\n${failures.length} check(s) failed.` : '\nAll checks passed.');
process.exit(failures.length ? 1 : 0);
