// End-to-end test: a nested entry (a block of a Matrix field) on its own edit page has a room that gets
// the server messages.
//
//   CRAFT_PASSWORD=… ENTRY_PATH=… STATE='<command>' CARD='<command>' CHANGE='<command>' node tests/e2e/nested.mjs
//
// 1. A and B open the edit page of the same nested entry (/admin/edit/<id>) and are in one room. Both type.
// 2. A clicks "Save": the nested entry has both texts, B sees who saved and stays in the room. B types
//    more and saves: the nested entry has that too.
// 3. A and B open the page again. A console save changes the nested entry: both get the notice of an
//    outside change, and the field shows the stored text.
// 4. A opens the owner's page in a second tab, changes the same block there and clicks "Save". B, in the
//    nested entry's room, gets the notice of an outside change (not "saved"), and the field shows the
//    stored text.
//
//   STATE   prints the live e2e entry (tests/fixtures/entry-state.php): its blocks ([{id, text}])
//   CARD    prints the stored fields of the nested entry {id} (tests/fixtures/card-fields.php)
//   CHANGE  saves the text {text} in the nested entry {id} (tests/fixtures/nested-change.php)
import { caretTo, launch } from './browser.mjs';
import { check, finish, fixture, inputOf, noticeMatches, open, openTab, ready, required, saveButton, valueIs } from './helpers.mjs';

const USER_A = process.env.USER_A ?? 'e2e-a';
const USER_B = process.env.USER_B ?? 'e2e-b';
const SLOW = Number(process.env.SLOW || 1);
const { ENTRY_PATH, STATE, CARD, CHANGE } = required('CRAFT_URL', 'ENTRY_PATH', 'STATE', 'CARD', 'CHANGE');

const TEXT = ['fields', 'blockText'];
const settle = (page, ms = 800) => page.waitForTimeout(ms * SLOW);
const room = (page) => page.evaluate(() => window.CraftMultiplayer?.status()?.room ?? null);
const type = async (page, path, text) => {
    await inputOf(page, path).click();
    await caretTo(page, 'end');
    await page.keyboard.type(text, { delay: 15 });
};
/** Records every notice text of the page from now on: a notice hides after 8 s. */
const recordNotices = (page) =>
    page.evaluate(() => {
        window.__mpNotices = [];
        new MutationObserver(() => {
            const text = document.querySelector('.mp-notice')?.textContent;
            if (text && window.__mpNotices.at(-1) !== text) window.__mpNotices.push(text);
        }).observe(document.body, { childList: true, subtree: true, characterData: true });
    });
const notices = (page) => page.evaluate(() => window.__mpNotices ?? []);
/** Waits until the nested entry has a stored text, and returns the last stored text. */
async function storedText(page, id, wanted) {
    const deadline = Date.now() + 15000 * SLOW;
    let last = null;
    while (Date.now() < deadline) {
        last = fixture(CARD, { id })?.blockText ?? null;
        if (last === wanted) break;
        await page.waitForTimeout(1000);
    }
    return last;
}

const browser = await launch();
const block = fixture(STATE).blocks?.[0];
if (!block) {
    console.error('The e2e entry has no block in the field `blocks`: run tests/run.sh setup.');
    process.exit(1);
}
// Craft's edit URL of an element without a section of its own (Entry::getCpEditUrl()).
const PATH = `/admin/edit/${block.id}`;
const ROOM = `multiplayer.entry.${block.id}.`;

// 1. The same nested entry on two pages.
let a = await open(browser, USER_A, 'A', PATH);
const b = await open(browser, USER_B, 'B', PATH);
check((await ready(a)) && (await ready(b)), 'A and B join a room on the nested entry\'s own page');
check((await room(a))?.startsWith(ROOM) && (await room(a)) === (await room(b)), `Both are in the nested entry's room (${await room(a)} / ${await room(b)})`);

await type(a, TEXT, ' (A)');
check(await valueIs(b, TEXT, `${block.text} (A)`, 10000), 'B gets A\'s text');
await type(b, TEXT, ' (B)');
const both = `${block.text} (A) (B)`;
check(await valueIs(a, TEXT, both, 10000), 'A gets B\'s text');
// The autosaves make the provisional drafts.
await settle(a, 2500);

// 2. A saves; B keeps the room and saves later.
await recordNotices(b);
await saveButton(a).dispatchEvent('click');
check((await storedText(a, block.id, both)) === both, 'A\'s save stores both texts in the nested entry');
check(await noticeMatches(b, /saved the entry/, 10000), `B sees who saved: ${JSON.stringify(await notices(b))}`);
check((await notices(b)).some((n) => n.includes(USER_A)) && !(await notices(b)).some((n) => /outside the live session/.test(n)), 'The notice names A, and is not the notice of an outside change');
check((await room(b))?.startsWith(ROOM), `B is still in the room (${await room(b)})`);
check(await valueIs(b, TEXT, both, 2000), 'B\'s field keeps the saved text');
await type(b, TEXT, ' + more');
await settle(b, 2500);
await saveButton(b).dispatchEvent('click');
check((await storedText(b, block.id, `${both} + more`)) === `${both} + more`, 'B\'s later save stores B\'s new text');
await settle(b, 2000);

// 3. A change from outside the room.
await a.goto(new URL(PATH, a.url()).href);
await b.goto(new URL(PATH, b.url()).href);
check((await ready(a)) && (await ready(b)), 'A and B join the room again');
await settle(a, 1500);
const outside = `Outside-${Date.now()}`;
check(fixture(CHANGE, { id: block.id, text: outside }) === 'saved', 'The console saves the nested entry');
for (const [page, who] of [[a, 'A'], [b, 'B']]) {
    check(await noticeMatches(page, /outside the live session/, 10000), `${who} gets the notice of the outside change`);
    check(await valueIs(page, TEXT, outside, 10000), `${who}'s field shows the stored text`);
}

// 4. A save on the owner's page while the nested entry's room is open.
await settle(b, 9000);
await recordNotices(b);
// B has text that is not saved in a field that the owner's page does not change.
await type(b, ['title'], ' (B)');
const title = await inputOf(b, ['title']).inputValue();
const owner = await openTab(a, 'A owner', ENTRY_PATH);
check(await ready(owner), 'A opens the owner\'s page in a second tab');
await owner.getByRole('tab', { name: 'More fields' }).click();
// The owner's form names an inline block by its UID: find the block's control by its stored text.
const inline = await owner.evaluate((text) => {
    for (const control of document.querySelectorAll('[data-ui-control-path]')) {
        const path = JSON.parse(control.dataset.uiControlPath);
        if (path[1] === 'blocks' && path.at(-1) === 'blockText' && control.querySelector('input:not([type=hidden]), textarea')?.value === text) return path;
    }
    return null;
}, outside);
check(inline !== null, 'The owner\'s page shows the block with the stored text');
await inputOf(owner, inline).scrollIntoViewIfNeeded();
await type(owner, inline, ' (owner)');
await settle(owner, 2500);
await owner.getByRole('tab', { name: 'Content' }).click();
await saveButton(owner).dispatchEvent('click');
const fromOwner = `${outside} (owner)`;
check((await storedText(owner, block.id, fromOwner)) === fromOwner, 'The save of the owner\'s page stores the block');
check(await noticeMatches(b, /outside the live session/, 10000), `B, in the nested entry's room, gets the notice of an outside change: ${JSON.stringify(await notices(b))}`);
check(!(await notices(b)).some((n) => /saved the entry/.test(n)), 'B gets no "saved" notice for the save of the owner\'s page');
check(await valueIs(b, TEXT, fromOwner, 10000), 'B\'s field shows the text that the owner\'s page stored');
check((await inputOf(b, ['title']).inputValue()) === title && title.endsWith(' (B)'), `B keeps the text in the field that the owner's page did not change (${title})`);
check((await room(b))?.startsWith(ROOM), 'B is still in the nested entry\'s room');
// B's next autosave must not bring the old text back.
await settle(b, 4000);
check((fixture(CARD, { id: block.id })?.blockText ?? null) === fromOwner, 'The nested entry keeps the text of the owner\'s save');

await browser.close();
finish();
