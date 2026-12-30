// Unit test for the card lists of the form binding (resources/js/form-cards.js): a page that joins after
// a card was added, and two members who add a card at the same time.
// Run: node --test tests/unit/card-lists.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installDom, fakeRenderer, fakeSession } from './form-harness.mjs';

const dom = installDom();
const { bindForm } = await import('../../resources/js/fields.js');
const { addedCards, withChanges } = await import('../../resources/js/form-cards.js');

const KEY = JSON.stringify(['fields', 'cards']);

// The cards view of the page: `cards` holds the IDs that it shows.
let cards = [];
const box = {
    closest: () => null,
    contains: () => true,
    querySelectorAll: () => cards.map((id) => ({ dataset: { id }, innerText: `Card ${id}` })),
};
document.querySelectorAll = (selector) => (selector.startsWith('[data-ui-control-path') ? [box] : []);
const listeners = [];
document.addEventListener = (type, listener) => listeners.push([type, listener]);
/** The local user uses the cards view. */
const useCards = () => listeners.filter(([type]) => type === 'pointerdown').forEach(([, listener]) => listener({ target: box }));

/**
 * A page of a live entry that shows `shown`, in a room whose list is `room` (null: the room has none).
 * `requests` gets each request of the page to the server: [action, ids].
 */
function page(shown, room) {
    cards = shown;
    const renderer = fakeRenderer({ fields: { cards: [] } }, [
        { path: ['fields', 'cards'], component: 'craft:nested-elements', writable: true, props: { manager: { ownerId: 1, fieldId: 5, attribute: 'f5', elementType: 'Entry' } } },
    ]);
    const session = fakeSession();
    session.context.craft = { actionUrl: 'https://cms.test/actions', csrfTokenValue: 't' };
    const structures = session.doc.getMap('form-structure');
    const put = (ids, token, gone) => session.doc.transact(() => structures.set(KEY, JSON.stringify({ ids, token, gone })), 'remote');
    if (room) put(room, 'start');
    const requests = [];
    globalThis.location = { href: 'https://cms.test/admin' };
    globalThis.fetch = async (url, init) => {
        requests.push([String(url).split('/').at(-1), JSON.parse(init.body).ids]);
        return { ok: true, json: async () => ({}) };
    };
    const form = bindForm(session, { origin: { source: 'test' } });
    dom.useApp([renderer]);
    form.start();
    return {
        requests,
        put,
        ids: () => JSON.parse(structures.get(KEY)).ids,
        gone: () => JSON.parse(structures.get(KEY)).gone,
        token: () => JSON.parse(structures.get(KEY)).token,
        /** The local user changes the list to `next`, and the binding sees it. */
        change(next) {
            cards = next;
            useCards();
            form.check();
        },
        settle: () => new Promise((resolve) => setTimeout(resolve, 0)),
        destroy: () => form.destroy(),
    };
}

test('finds the new cards of a page, and the card whose place a changed copy took', () => {
    assert.deepEqual([...addedCards(['1', '2'], ['1', '2', '5'])], [['5', null]]);
    assert.deepEqual([...addedCards(['1', '2'], ['11', '2'])], [['11', '1']]);
    assert.deepEqual([...addedCards(['1', '2'], ['5', '1', '2'])], [['5', null]]);
});

test("puts a page's changes into the room's list", () => {
    assert.deepEqual(withChanges(['1', '2', '9'], ['1', '2'], ['1', '2', '5']), ['1', '2', '5', '9']);
    assert.deepEqual(withChanges(['1', '2', '9'], ['1', '2'], ['11', '2']), ['11', '2', '9'], 'a changed copy is not there with its card');
    assert.deepEqual(withChanges(['1', '2', '9'], ['1', '2'], ['2']), ['2', '9'], 'a card that the page removed goes out');
    assert.deepEqual(withChanges(['2', '9'], ['1', '2'], ['1', '2', '5']), ['2', '5', '9'], 'a card that the room removed stays out');
});

test('a page that joined after a card was added sends the room list with its new card', async () => {
    const p = page(['1', '2'], ['1', '2', '9']);
    assert.deepEqual(p.requests, [], 'a user who only opens the entry gets no draft');
    p.change(['1', '2', '5']);
    assert.deepEqual(p.ids(), ['1', '2', '5', '9'], "the other member's card 9 stays in the room");
    await p.settle();
    assert.deepEqual(p.requests, [['adopt', [1, 2, 5, 9]]], "the user's draft gets the room's cards");
    // The next change comes from a page that has the room's list.
    p.change(['1', '2', '5']);
    p.change(['1', '5', '9']);
    assert.deepEqual(p.ids(), ['1', '5', '9']);
    p.destroy();
});

test('a page that joined late and saved a card sends its changed copy in the place of the card', async () => {
    const p = page(['1', '2'], ['1', '2', '9']);
    p.change(['11', '2']);
    assert.deepEqual(p.ids(), ['11', '2', '9'], 'card 1 is not there two times');
    await p.settle();
    assert.deepEqual(p.requests, [['adopt', [11, 2, 9]]]);
    p.destroy();
});

test('a page that joined late applies a remote list as before', async () => {
    const p = page(['1', '2'], ['1', '2', '9']);
    p.put(['1', '2', '9', '10'], 'other');
    await p.settle();
    assert.deepEqual(p.requests, [['adopt', [1, 2, 9, 10]]]);
    p.change(['1', '2', '9', '10', '5']);
    assert.deepEqual(p.ids(), ['1', '2', '9', '10', '5'], 'the page list is the room list now');
    p.destroy();
});

test('two members add a card at the same time: both cards stay', async () => {
    const p = page(['1', '2'], ['1', '2']);
    p.change(['1', '2', '5']);
    assert.deepEqual(p.ids(), ['1', '2', '5']);
    // The other member's list, sent at the same time, wins in the room.
    p.put(['1', '2', '7'], 'other');
    assert.deepEqual(p.ids(), ['1', '2', '5', '7'], 'the page puts its card back');
    await p.settle();
    assert.deepEqual(p.requests, [['adopt', [1, 2, 5, 7]]], 'the draft keeps card 5 and gets card 7');
    // The other member has card 5 now, and deletes it: the page does not put it back.
    cards = ['1', '2', '5', '7'];
    p.put(['1', '2', '5', '7'], 'other-2');
    p.put(['1', '2', '7'], 'other-3');
    assert.deepEqual(p.ids(), ['1', '2', '7']);
    assert.equal(p.token(), 'other-3', 'the page sends nothing');
    p.destroy();
});

test("a member's new card goes back into the room list only for a short time", () => {
    const p = page(['1', '2'], ['1', '2']);
    p.change(['1', '2', '5']);
    const now = Date.now;
    Date.now = () => now() + 16000;
    try {
        p.put(['1', '2'], 'other');
    } finally {
        Date.now = now;
    }
    assert.deepEqual(p.ids(), ['1', '2'], 'a list without the card is a delete now');
    p.destroy();
});

test('a list names the cards that its sender took out', () => {
    const p = page(['1', '2', '5'], ['1', '2', '5']);
    p.change(['1', '2', '12']);
    assert.deepEqual(p.gone(), ['5'], 'a changed copy replaced card 5');
    p.change(['1', '12']);
    assert.deepEqual(p.gone(), ['2'], 'a delete');
    p.change(['1', '12', '13']);
    assert.equal(p.gone(), undefined, 'a new card takes no card out');
    p.destroy();
});

test("a member's new card that another member saved or deleted does not go back", async () => {
    // The other member had card 5, and saved it in a slideout: the changed copy 12 replaced it.
    let p = page(['1', '2'], ['1', '2']);
    p.change(['1', '2', '5']);
    p.put(['1', '2', '12'], 'other', ['5']);
    assert.deepEqual(p.ids(), ['1', '2', '12'], 'the card is there one time');
    assert.equal(p.token(), 'other', 'the page sends nothing');
    await p.settle();
    assert.deepEqual(p.requests, [['adopt', [1, 2, 12]]]);
    p.destroy();
    // The page's own changed copy 11 of card 1, and the other member's copy 12 of it.
    p = page(['1', '2'], ['1', '2']);
    p.change(['11', '2']);
    p.put(['12', '2'], 'other', ['11']);
    assert.deepEqual(p.ids(), ['12', '2']);
    p.destroy();
    // The other member deleted card 5.
    p = page(['1', '2'], ['1', '2']);
    p.change(['1', '2', '5']);
    p.put(['1', '2'], 'other', ['5']);
    assert.deepEqual(p.ids(), ['1', '2'], 'the delete counts at once');
    p.destroy();
});
