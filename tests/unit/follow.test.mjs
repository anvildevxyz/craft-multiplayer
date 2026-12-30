// Unit tests for follow mode (resources/js/follow.js): the place of a state, the state of a user,
// and the controller: it follows the member's place, and stops on input, Escape, a second click, and
// when the member leaves.
// Run: node --test tests/unit/follow.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFollow, placeOf, showPlace, stateOfUser } from '../../resources/js/follow.js';

test('the place of a state: a CKEditor field, a field in a slideout, another field, no field', () => {
    assert.deepEqual(placeOf({ f: 'fields.richBody', a: 'x', h: 'y' }), { scope: 'page', editor: 'fields.richBody' });
    assert.deepEqual(placeOf({ f: 'element:269|fields.blockRich' }), { scope: 'element:269', editor: 'element:269|fields.blockRich' });
    assert.deepEqual(placeOf({ p: '["fields","subtitle"]', sc: 'page' }), { scope: 'page', key: '["fields","subtitle"]' });
    assert.deepEqual(placeOf({ p: '["title"]', sc: 'element:269' }), { scope: 'element:269', key: '["title"]' });
    assert.deepEqual(placeOf({ p: '["title"]' }), { scope: 'page', key: '["title"]' });
    assert.equal(placeOf(null), null);
    assert.equal(placeOf(undefined), null);
});

test('the state of a user: a state in a field before one without, a visible tab before a hidden one', () => {
    const remote = new Map([
        [10, { user: { id: '7' }, s: { p: '["title"]' }, hidden: true }],
        [11, { user: { id: '7' }, s: null }],
        [12, { user: { id: '8' }, s: { f: 'fields.richBody' } }],
        [13, { user: { id: '7' }, s: { f: 'fields.richBody' } }],
    ]);
    assert.equal(stateOfUser(remote, 7).clientId, 13);
    remote.delete(13);
    assert.equal(stateOfUser(remote, '7').clientId, 10, 'a hidden tab in a field before a visible tab in no field');
    assert.equal(stateOfUser(remote, 9), null);
});

test('the state of a user: of two tabs in a field, the one that changed last', () => {
    const remote = new Map([
        [10, { user: { id: '7' }, s: { p: '["title"]' } }],
        [11, { user: { id: '7' }, s: { f: 'fields.richBody' } }],
    ]);
    assert.equal(stateOfUser(remote, 7, new Map([[10, 2], [11, 1]])).clientId, 10);
    assert.equal(stateOfUser(remote, 7, new Map([[10, 2], [11, 3]])).clientId, 11);
});

/** A follow controller on fakes: an awareness with renderers, a transport, a document. */
function setup({ shows = () => true } = {}) {
    const renderers = new Set();
    const leaving = [];
    const doc = new EventTarget();
    const shown = [];
    const changes = [];
    const follow = createFollow({
        awareness: { addRenderer: (fn) => renderers.add(fn), removeRenderer: (fn) => renderers.delete(fn) },
        transport: { listen: (type, fn) => type === 'leaving' && leaving.push(fn) },
        go: (place, clientId, moved) => {
            shown.push({ ...place, clientId, moved });
            return shows(place);
        },
        onChange: (member, reason) => changes.push([member?.name ?? null, reason]),
        ignore: (target) => target?.inBar === true,
        doc,
    });
    const render = (remote) => renderers.forEach((fn) => fn(remote));
    const input = (type, extra = {}) => {
        const event = new Event(type);
        for (const [name, value] of Object.entries(extra)) Object.defineProperty(event, name, { value });
        doc.dispatchEvent(event);
    };
    const leave = (id) => leaving.forEach((fn) => fn({ id }));
    return { follow, render, input, leave, shown, changes, renderers };
}

const at = (s, clientId = 20) => new Map([[clientId, { user: { id: '7' }, s }]]);

test('follow mode shows the member\'s place, and tells when the place changed', () => {
    const { follow, render, shown, changes } = setup();
    follow.start({ id: 7, name: 'Seven' });
    assert.deepEqual(changes, [['Seven', null]]);
    render(at({ p: '["title"]', sc: 'page' }));
    render(at({ p: '["title"]', sc: 'page', a: 'x' }));
    render(at({ f: 'element:9|fields.blockRich' }));
    render(at(null));
    assert.deepEqual(shown, [
        { scope: 'page', key: '["title"]', clientId: 20, moved: true },
        { scope: 'page', key: '["title"]', clientId: 20, moved: false },
        { scope: 'element:9', editor: 'element:9|fields.blockRich', clientId: 20, moved: true },
    ]);
});

test('a place that the page could not show yet stays new: a slideout or a card that comes later opens', () => {
    let ready = false;
    const { follow, render, shown } = setup({ shows: () => ready });
    follow.start({ id: 7, name: 'Seven' });
    render(at({ p: '["title"]', sc: 'element:9' }));
    render(at({ p: '["title"]', sc: 'element:9', a: 'x' }));
    ready = true;
    render(at({ p: '["title"]', sc: 'element:9', a: 'y' }));
    render(at({ p: '["title"]', sc: 'element:9', a: 'z' }));
    assert.deepEqual(shown.map((x) => x.moved), [true, true, true, false]);
});

test('the tab of the followed user that changed last wins', () => {
    const { follow, render, shown } = setup();
    follow.start({ id: 7, name: 'Seven' });
    const one = { user: { id: '7' }, s: { p: '["title"]' } };
    const two = { user: { id: '7' }, s: { f: 'fields.richBody' } };
    render(new Map([[10, one], [11, two]]));
    // Tab 10 sends a new state; tab 11 keeps its old one.
    render(new Map([[10, { ...one, s: { p: '["fields","subtitle"]' } }], [11, two]]));
    assert.equal(shown.at(-1).key, '["fields","subtitle"]');
    render(new Map([[10, { ...one, s: { p: '["fields","subtitle"]' } }], [11, { ...two }]]));
    assert.equal(shown.at(-1).editor, 'fields.richBody');
});

test('a key, a click, a wheel or a touch scroll stops follow mode; input in the bar does not', () => {
    for (const type of ['keydown', 'pointerdown', 'wheel', 'touchmove']) {
        const { follow, input, changes, renderers } = setup();
        follow.start({ id: 7, name: 'Seven' });
        input(type, { target: { inBar: true } });
        assert.ok(follow.following(), `${type} in the bar`);
        input(type);
        assert.equal(follow.following(), null, type);
        assert.deepEqual(changes.at(-1), [null, 'input']);
        assert.equal(renderers.size, 0, 'the renderer goes');
    }
});

test('Escape stops follow mode, also in the bar, and goes no further (a slideout stays open)', () => {
    const { follow, input, changes } = setup();
    follow.start({ id: 7, name: 'Seven' });
    let stopped = false;
    input('keydown', { key: 'Escape', target: { inBar: true }, stopPropagation: () => (stopped = true) });
    assert.equal(follow.following(), null);
    assert.deepEqual(changes.at(-1), [null, 'stop']);
    assert.equal(stopped, true);
});

test('a second click on the avatar stops; a click on another avatar follows the other member', () => {
    const { follow, changes } = setup();
    follow.toggle({ id: 7, name: 'Seven' });
    follow.toggle({ id: 8, name: 'Eight' });
    assert.equal(follow.following().name, 'Eight');
    follow.toggle({ id: 8, name: 'Eight' });
    assert.equal(follow.following(), null);
    assert.deepEqual(changes, [['Seven', null], [null, 'switch'], ['Eight', null], [null, 'stop']]);
});

test('follow mode stops when the member leaves the room, not when another member leaves', () => {
    const { follow, leave, changes } = setup();
    follow.start({ id: 7, name: 'Seven' });
    leave(3);
    assert.ok(follow.following());
    leave(7);
    assert.equal(follow.following(), null);
    assert.deepEqual(changes.at(-1), [null, 'left']);
});

test("after follow mode opens a slideout, the focus that Craft moves into it is dropped; the user's own click keeps its focus", () => {
    globalThis.window = new EventTarget();
    globalThis.MouseEvent ??= class extends Event {};
    let opened = 0;
    const card = { closest: () => null, scrollIntoView() {}, dispatchEvent: (event) => event.type === 'dblclick' && opened++ };
    /** A focus that moves to a field in a slideout. Returns true when the page dropped it. */
    const focusInSlideout = () => {
        let blurred = false;
        const event = new Event('focusin');
        Object.defineProperty(event, 'target', { value: { closest: (selector) => (selector === '.slideout-panel' ? {} : null), blur: () => (blurred = true) } });
        window.dispatchEvent(event);
        return blurred;
    };
    const { follow, render, input } = setup({ shows: (place) => showPlace(place, 20, true, { scopeOf: () => undefined, editableOf: () => undefined, cardOf: () => card }) });
    follow.start({ id: 7, name: 'Seven' });
    render(at({ p: '["title"]', sc: 'element:9' }));
    assert.equal(opened, 1, 'the card gets one double click');
    assert.equal(focusInSlideout(), true, "Craft's focus in the new slideout is not the user's");
    // The user clicks a field in the slideout: follow mode ends, and the field keeps the focus.
    input('pointerdown');
    assert.equal(follow.following(), null);
    assert.equal(focusInSlideout(), false);
});
