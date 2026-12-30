// End-to-end test: author colors in plain text fields and in CKEditor fields.
//
//   tests/run.sh authors
//   CRAFT_PASSWORD=… CRAFT_URL=… ENTRY_PATH=… STATE='<command>' node tests/e2e/authors.mjs
//
// B's checkbox "Show author colors" is off by default: no colors. B turns it on. A and B type in the
// subtitle: B sees A's text in A's color and its own text in its own color; the text from before the
// session has none. A hover shows A's name, and the field's description has it. After a reload the
// checkbox stays on. A and B write in the rich text: B sees each text in its author's color. A saves:
// the stored subtitle is the plain text, and the stored rich text has no marks.
import { launch } from './browser.mjs';
import { appendToBody, check, editorData, fixture, finish, inputOf, open as openAs, ready, required, saveButton, until, valueIs } from './helpers.mjs';

const { ENTRY_PATH } = required('CRAFT_URL', 'ENTRY_PATH', 'STATE');
const USER_A = process.env.USER_A ?? 'e2e-a';
const USER_B = process.env.USER_B ?? 'e2e-b';
const SUBTITLE = ['fields', 'subtitle'];

// The suite uses the test hooks (CraftMultiplayer.testing).
const browser = await launch({ testHooks: true });
const open = (user, name) => openAs(browser, user, name, ENTRY_PATH);
const a = await open(USER_A, 'A');
const b = await open(USER_B, 'B');
check((await ready(a)) && (await ready(b)), 'A and B join the room');

const userId = (page) => page.evaluate(() => String(window.CraftMultiplayer.session.context.userId));
const idA = await userId(a);
const idB = await userId(b);
const menuButton = b.getByRole('button', { name: 'Co-editing options' });
const authorBox = () => b.getByRole('checkbox', { name: 'Show author colors' });
/** The author ranges of the subtitle on B's page, with their text. */
async function rangesOnB() {
    const value = await inputOf(b, SUBTITLE).inputValue();
    const ranges = await b.evaluate((key) => window.CraftMultiplayer.testing.authors(key) ?? [], SUBTITLE.join('.'));
    return ranges.map(({ from, to, userId }) => [value.slice(from, to), userId]);
}
/** The author marks that B's page drew, by user ID. */
const marksOnB = () => b.evaluate(() => [...document.querySelectorAll('.mp-author')].map((el) => el.dataset.user));
/** Waits until B's page draws a mark in the color of this user (in the layers that match `layer`). */
const seesMark = (id, layer = '.mp-page-layer') =>
    until(b, ([user, sel]) => [...document.querySelectorAll(`${sel} .mp-author`)].some((el) => el.dataset.user === user), [id, layer]);
/** The text of the notes that describe an element (its aria-describedby). */
const notesOf = (locator) =>
    locator.evaluate((el) => (el.getAttribute('aria-describedby') ?? '').split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? '').join(' '));

const before = await inputOf(a, SUBTITLE).inputValue();

// 1. Off by default: no marks.
await inputOf(a, SUBTITLE).click();
await a.keyboard.press('End');
await a.keyboard.type(' from A', { delay: 20 });
check(await valueIs(b, SUBTITLE, `${before} from A`), 'B gets A\'s text');
await menuButton.click();
check(!(await authorBox().isChecked()), 'the checkbox "Show author colors" is off by default');
check((await marksOnB()).length === 0, 'B sees no author colors by default');

// 2. B turns the colors on: A's text has A's color; the text from before has none.
await authorBox().check();
await b.keyboard.press('Escape');
check(await seesMark(idA), 'B sees A\'s text in A\'s color');
const ranges = await rangesOnB();
check(JSON.stringify(ranges) === JSON.stringify([[' from A', idA]]), `only A's new text has an author (${JSON.stringify(ranges)}; before: "${before}")`);

// 3. B types too: B's own text has B's color.
await inputOf(b, SUBTITLE).click();
await b.keyboard.press('Home');
await b.keyboard.type('B: ', { delay: 20 });
check(await seesMark(idB), 'B sees its own text in its color');
check(JSON.stringify(await rangesOnB()) === JSON.stringify([['B: ', idB], [' from A', idA]]), 'each author has their text');

// 4. The hover shows A's name; the field's description has it for a screen reader.
const box = await b.evaluate((id) => {
    const mark = [...document.querySelectorAll('.mp-author')].find((el) => el.dataset.user === id);
    const r = mark.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}, idA);
await b.mouse.move(box.x, box.y);
const nameA = await a.evaluate(() => window.CraftMultiplayer.session.context.userName);
check(await until(b, (name) => document.querySelector('.mp-author-tip')?.textContent === name, nameA), `the hover shows A's name (${nameA})`);
const description = await notesOf(inputOf(b, SUBTITLE));
check(description.includes(`${nameA} wrote “ from A”.`), `the field's description names A (${description})`);
await b.mouse.move(5, 5);
check(await until(b, () => !document.querySelector('.mp-author-tip')), 'the name goes when the pointer leaves the text');

// 5. After a reload the checkbox stays on.
b.removeAllListeners('dialog');
b.on('dialog', (dialog) => dialog.accept().catch(() => {}));
await b.reload();
check(await ready(b), 'B joins again after the reload');
await menuButton.click();
check(await authorBox().isChecked(), 'the checkbox is still on after the reload');
await b.keyboard.press('Escape');
// The same session: B's own earlier text keeps B's color, A's text keeps A's.
await inputOf(a, SUBTITLE).click();
await a.keyboard.press('End');
await a.keyboard.type('!', { delay: 20 });
check(await seesMark(idA), 'B sees A\'s colors after the reload');
check(await seesMark(idB), 'B sees its own earlier text in its color after the reload');

// 6. The rich text: A and B write in it; B sees each text in its author's color, in the editor's layer.
await appendToBody(a, ' rich from A');
await appendToBody(b, 'rich from B ', 'fields.richBody', 0);
check(await seesMark(idA, '.mp-author-layer'), 'B sees A\'s rich text in A\'s color');
check(await seesMark(idB, '.mp-author-layer'), 'B sees its own rich text in its color');
const richNote = await notesOf(b.locator('.ck-editor__editable').first());
check(richNote.includes('wrote “ rich from A”.'), `the rich text's description names A's text (${richNote})`);
check(!/mp-author/.test((await editorData(b)) ?? 'mp-author'), 'the rich text data has no marks');

// 7. The saved subtitle is the plain text: the colors never go into the value.
const value = await inputOf(a, SUBTITLE).inputValue();
check(!/[<>]/.test(value) && value.includes('B: ') && value.endsWith(' from A!'), `the subtitle value is plain text (${value})`);
await saveButton(a).dispatchEvent('click');
await a.waitForTimeout(4000);
const stored = fixture(process.env.STATE).subtitle;
check(stored === value, `the stored subtitle is the plain text (${JSON.stringify(stored)})`);
const storedRich = fixture(process.env.STATE).richBody ?? '';
check(storedRich.includes('rich from A') && !/mp-author|--mp-author/.test(storedRich), 'the stored rich text has the text and no marks');

await browser.close();
finish();
