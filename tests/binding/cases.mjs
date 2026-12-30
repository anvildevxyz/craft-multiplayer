// Fixed two-editor cases for the binding (cases.html). Run: npm run test:cases
// Exit code 1 if a case gives other HTML than expected, or the two editors differ.
import { chromium } from 'playwright';
import { serve } from './serve.mjs';

const expected = {
  splitMiddleTypeEnd: '<p>Hello</p><p>&nbsp;world!?</p>',
  // Text after an emoji: each edit stays at its place.
  astralType: '<p>X\u{1F600}abcd</p>',
  astralDelete: '<p>X\u{1F600}ac</p>',
  astralBold: '<p>X\u{1F600}ab<strong>c</strong></p>',
  // A member that is not the leader writes no post-fix when it binds a field; the leader does.
  bindHoldsPostFix: '[[false,[2,2]],[true,[2,2]]]',
  splitEndTypeEnd: '<p>Hello world!</p><p>&nbsp;</p>',
  splitStartTypeEnd: '<p>&nbsp;</p><p>Hello world!</p>',
  splitListItemTypeEnd: '<ul><li>Hello</li><li>&nbsp;world!</li></ul>',
  // Known cost of giving a split block's Yjs element to the tail (binding.js, onSplit): B's text moves to the start of the second block.
  splitMiddleTypeStart: '<p>Hello</p><p>X world</p>',
  // Accepted cost (concurrent splits of one block): each split copies its head, so the head is
  // there twice, and a concurrent delete in the head is lost. A fix of the split changes these values.
  splitSameOffset: '<p>Hello</p><p>Hello</p><p>&nbsp;world</p>',
  splitTwoOffsets: '<p>Hello</p><p>Hello wo</p><p>rld</p>',
  splitAgainstDelete: '<p>Hello</p><p>&nbsp;world</p>',
  // A join of two paragraphs, or a block quote around a paragraph, deletes the Yjs element of the block
  // and writes its text again. B's text, typed in that block at the same time, stays: A writes it into
  // the copy, at its place and with its format.
  mergeAgainstInsert: '<p>HelloworldX</p>',
  mergeAgainstTwoInserts: '<p>HelloworldXY</p>',
  mergeAgainstInsertStart: '<p>HelloXwoYrld</p>',
  typeOverJoinAgainstInsert: '<p>HelZrldX</p>',
  typeOverJoinAgainstInsertMiddle: '<p>HelZrXld</p>',
  mergeAgainstBoldInsert: '<p>Helloworld<strong>X</strong></p>',
  mergeAndWrapAgainstInsert: '<blockquote><p>HelloworldX</p></blockquote>',
  wrapAgainstInsert: '<blockquote><p>HelloX</p></blockquote>',
  unwrapAgainstInsert: '<p>HelloX</p>',
  // A deleted block is no move: text that B types in it at the same time goes with it.
  removeAgainstInsert: '<p>Hello</p>',
  // A split in a block quote or a table cell while the other member types at the end keeps all text.
  splitInQuoteTypeEnd: '<blockquote><p>Hello</p><p>&nbsp;world!</p></blockquote>',
  splitInCellTypeEnd: '<figure class="table"><table><tbody><tr><td><p>Hello</p><p>&nbsp;world!</p></td></tr></tbody></table></figure>',
  // Two rows and a column more: 3 rows of 3 cells on both editors.
  tableRowColumnSlowLeader: '[null,[3,3,3],null]',
  // B's keystroke in the row that misses a cell goes out at once as text; the held cell waits for A's.
  tableHoldTypeInCell: '["x",[3,3,3],"x"]',
  // A keystroke elsewhere during the hold reaches A at once; the table keeps 3 cells in each row.
  tableHoldTypeElsewhere: '[true,[3,3,3],true]',
  // An attribute of a cell in that row goes out at once and does not write the row's list.
  tableHoldCellAttribute: '["on",[3,3,3],"on"]',
  // B's keystroke in the cell that its held post-fix added has no place in Yjs without the post-fix:
  // both go out, the table gets a column too many (accepted cost), and the text stays.
  tableHoldTypeInFixedCell: '["x",[4,4,4],"x"]',
  // Two members hold the same post-fix without a leader: the one with the shorter wait writes it, the other none.
  holdersWriteInTurn: '[3,3,3]',
  // The leader's post-fix arrives before the wait ends: B's hold ends at once, and B writes nothing.
  holdEndsWithLeaderFix: '[true,false,0,[3,3,3]]',
  // No post-fix arrives: both hold, B's timer ends its hold with one write, and A's hold ends with B's version.
  holdEndsByTimer: '[[true,true],false,1,false,[3,3,3]]',
  // A part of the post-fix (one of two rows) does not end the hold; the rest does. B writes nothing.
  holdStaysForPartialFix: '[true,false,0,[3,3,3,3],"x"]',
  // No post-fixer more after two binds again; the wrap fixer of the third binding still runs.
  rebindPostFixers: '[0,0,"<p>x</p><p>a</p>"]',
  // The stored Bold of an empty list item syncs, and so does its bold list marker.
  storedSelectionSyncs: '[true,"<ul><li>a</li><li class=\\"ck-list-marker-bold\\">&nbsp;</li></ul>"]',
  // Undo: A has one step (its column, not the post-fix), and the first undo takes it.
  undoSkipsLeaderFix: '[1,0,[3,3,3]]',
  // setData and an isUndoable: false change are no steps; a typed word is, and its undo keeps the stored value.
  undoSkipsNonUndoable: '[0,0,1,"<p>Stored!</p>"]',
  // Author colors: B's undo of the delete gives back A's text as A's; after B's Enter, the head
  // "B Hello" is written again (the split gives the Yjs element to the tail) and has no author.
  authorsUndoAndMoves: '[[[["B ","2"],[" A","1"]]],[[["B ","2"],[" A","1"]]],[[["B ","2"]],[[" A","1"]]]]',
};

const port = +(process.env.PORT || 8766);
const srv = await serve(port, 'cases.html');
const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
const page = await browser.newPage();
const errors = []; page.on('pageerror', (e) => errors.push(e.message));
await page.goto(`http://127.0.0.1:${port}/`); await page.waitForFunction('window.ready');
// FIX_WAIT: B's wait for the leader's post-fix in tableRowColumnSlowLeader (default 8000, the relay's).
// FIX_WAIT=2000 (the binding's default) shows the table getting a column more.
if (process.env.FIX_WAIT) await page.evaluate((ms) => { window.fixWait = ms; }, Number(process.env.FIX_WAIT));
let failed = 0;
for (const name of await page.evaluate(() => window.caseNames)) {
  const r = await page.evaluate((n) => window.runCase(n), name);
  const ok = r.a === r.b && r.a === expected[name];
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : `\n  A: ${r.a}\n  B: ${r.b}\n  expected: ${expected[name]}`}`);
}
if (errors.length) { failed++; console.log('PAGE ERRORS', errors); }
await browser.close(); srv.close();
process.exit(failed ? 1 : 0);
