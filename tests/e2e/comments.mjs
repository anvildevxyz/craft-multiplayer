// End-to-end test: anchored comments, the live highlight, and the markers.
//
//   tests/run.sh comments
//   CRAFT_PASSWORD=… CRAFT_URL=… ENTRY_PATH=… ANCHORS='<command>' STATE='<command>' node tests/e2e/comments.mjs
//
// The suite turns the setting on (tests/run.sh) and off again. A selects a sentence in the rich text:
// the button "Comment" shows; A writes a comment, which the server stores as a Craft comment with its
// anchor. B gets a marker "Comment by …" without a reload (the server message `comments`); a click on
// it opens the comment. B shows the comment's text (as a click on the comment does): the highlight is
// on the sentence.
// A types before the sentence and in the quote: B's highlight stays on the same words, and changes with
// the text in it.
// After a reload (a new session), B finds the text again. The editor's data and the saved HTML have no
// anchor markup. B deletes the sentence: the comment says that its text was removed, and its marker is
// gone. A deletes the comment through Craft: B loads the anchors again, without the comment.
import { launch } from './browser.mjs';
import { appendToBody, check, editorData, fixture, finish, noticeMatches, offsetIn, open as openAs, ready, removeFromBody, required, saveButton, select, until } from './helpers.mjs';

const { ENTRY_PATH } = required('CRAFT_URL', 'ENTRY_PATH', 'ANCHORS', 'STATE', 'DELETE_COMMENT');
const USER_A = process.env.USER_A ?? 'e2e-a';
const USER_B = process.env.USER_B ?? 'e2e-b';
const SENTENCE = 'The comment target sentence is here.';
const QUOTE = 'target sentence';

const browser = await launch();
const open = (user, name) => openAs(browser, user, name, ENTRY_PATH);
const a = await open(USER_A, 'A');
let b = await open(USER_B, 'B');
check((await ready(a)) && (await ready(b)), 'A and B join the room');

// 1. A selects the quote: the button "Comment" shows.
await appendToBody(a, ` ${SENTENCE}`);
const quoteAt = await offsetIn(a, QUOTE);
await select(a, 0, quoteAt, quoteAt + QUOTE.length);
const addButton = a.locator('.mp-comment-add');
check(await until(a, () => Boolean(document.querySelector('.mp-comment-add'))), 'the button "Comment" shows for a selection');

// 2. A writes the comment: a Craft comment with its anchor.
await addButton.click();
const box = a.getByRole('dialog', { name: `Comment on “${QUOTE}”` });
await box.locator('textarea').fill('This sentence needs a source.');
await box.getByRole('button', { name: 'Comment' }).click();
check(await until(a, () => !document.querySelector('.mp-comment-box')), 'the comment box closes after the save');
const saved = fixture(process.env.ANCHORS).filter((anchor) => anchor.quote === QUOTE).at(-1);
check(saved?.markdown === 'This sentence needs a source.' && saved.fieldPath === 'fields.richBody', `the server has the comment and its anchor (${JSON.stringify(saved)})`);
const id = saved?.commentId;

// 3. B gets the marker without a reload, and shows the comment's text: the highlight is on the sentence.
const markersOf = (page) => page.evaluate(() => window.CraftMultiplayer.session.comments.markers());
const hasMarker = (page) => until(page, (commentId) => window.CraftMultiplayer.session.comments.markers()
    .some((m) => m.commentId === commentId && /^Comment by (?!Someone$)./.test(m.label)), id);
check(await hasMarker(b), `B has a marker "Comment by …" for the new comment (${JSON.stringify(await markersOf(b))})`);
check(await hasMarker(a), 'A has the marker too');
const showOnB = (page) => page.evaluate((commentId) => window.CraftMultiplayer.session.comments.show(commentId), id);
const highlighted = (page) => page.evaluate(() => document.querySelectorAll('.mp-comment-layer .mp-comment-mark').length);
check((await showOnB(b)) === 'shown' && (await highlighted(b)) > 0, 'B sees the highlight on the commented text');
check(!/mp-comment/.test((await editorData(b)) ?? 'mp-comment'), 'the editor data has no anchor markup');

// 3a. A click on the marker opens the comment; Escape closes it and puts the focus on the marker again.
await b.locator('.mp-comment-marker').first().click();
const pop = b.getByRole('dialog', { name: /^Comment by / });
check(await pop.isVisible() && (await pop.textContent()).includes('This sentence needs a source.'), 'a click on the marker opens the comment');
await b.keyboard.press('Escape');
check(await until(b, () => !document.querySelector('.mp-comment-pop') && document.activeElement?.classList.contains('mp-comment-marker')), 'Escape closes the comment; the focus is on the marker');

// 3b. The highlight follows A's edits: text before the quote, then text in it, which A deletes again.
const highlightedText = (page) => page.evaluate(() => window.CraftMultiplayer.session.comments.highlighted());
/** Waits until B's highlight shows this text. */
const highlightIs = (text) => until(b, (t) => window.CraftMultiplayer.session.comments.highlighted() === t, text);
await appendToBody(a, 'Typed by A. ', 'fields.richBody', 0);
check(await highlightIs(QUOTE), `B's highlight stays on the same words after an edit before them (${await highlightedText(b)})`);
const inQuote = (await offsetIn(a, QUOTE)) + 'target'.length;
await appendToBody(a, ' long', 'fields.richBody', inQuote);
check(await highlightIs('target long sentence'), `B's highlight changes with an edit in the text (${await highlightedText(b)})`);
await removeFromBody(a, inQuote, ' long'.length);
check(await highlightIs(QUOTE), 'B\'s highlight is on the quote again');

// 4. A new session: B reloads and finds the text again.
await b.close();
b = await open(USER_B, 'B');
check(await ready(b), 'B joins again');
check((await showOnB(b)) === 'shown', 'B finds the commented text in a new session');

// 5. The saved HTML has no anchor markup.
await saveButton(a).dispatchEvent('click');
await a.waitForTimeout(4000);
const stored = fixture(process.env.STATE).richBody ?? '';
check(stored.includes(SENTENCE) && !/mp-comment|data-comment/.test(stored), 'the saved rich text has the sentence and no anchor markup');

// 6. B deletes the sentence: the comment says that its text was removed.
await removeFromBody(b, await offsetIn(b, SENTENCE), SENTENCE.length);
check((await showOnB(b)) === 'orphaned', 'the comment is orphaned when its text is gone');
check(await noticeMatches(b, /The commented text was removed\./), 'B sees "The commented text was removed."');
check(!(await markersOf(b)).some((m) => m.commentId === id), 'the marker is gone with its text');

// 7. A deletes the comment through Craft: B loads the anchors again, and the comment is not there.
fixture(process.env.DELETE_COMMENT, { id });
let missing = false;
for (let i = 0; i < 40 && !missing; i++) {
    missing = (await showOnB(b)) === 'missing';
    if (!missing) await b.waitForTimeout(250);
}
check(missing, 'B has no anchor for the deleted comment, without a reload');

await browser.close();
finish();
