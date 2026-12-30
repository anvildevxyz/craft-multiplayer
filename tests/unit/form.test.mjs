// Unit test for the form binding (resources/js/fields.js) with fake renderers: see form-harness.mjs.
// Run: node tests/unit/form.test.mjs

import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { installDom, fakeRenderer, fakeSession, linkDocs } from './form-harness.mjs';

const dom = installDom();
const { bindForm } = await import('../../resources/js/fields.js');
const { fieldRegistry } = await import('../../resources/js/registry.js');
const { SEP } = await import('../../resources/js/policy.js');

const forms = [];
/** A form binding of one client on its renderers. start: false leaves the start to the test. */
function client(renderers, { start = true, ...options } = {}) {
    const session = fakeSession(options);
    const origin = { source: `test-${forms.length}` };
    const form = bindForm(session, { origin });
    forms.push(form);
    // Each client has its own page: the binding finds the renderers of the client that runs.
    const on = (fn) => () => (dom.useApp(renderers), fn());
    const c = { session, doc: session.doc, form, renderers, origin, start: on(form.start), scan: on(form.scan), check: on(form.check) };
    if (start) c.start();
    return c;
}

/** The nodes of a form with a title (text), a dropdown and a date (values). */
const NODES = [
    { path: ['title'], component: 'craft:text', writable: true },
    { path: ['fields', 'color'], component: 'craft:dropdown', writable: true },
    { path: ['fields', 'when'], component: 'craft:date', writable: true },
];
const page = (title, color, date = '', time = '') => fakeRenderer({ title, fields: { color, when: { date, time, timezone: 'UTC' } } }, NODES);

/** Two clients with linked docs: a, the first in the room, and b, who joins with other values. */
function twoClients() {
    const ra = page('Hello', 'red');
    const rb = page('Old title', 'blue');
    const a = client([ra], { start: false, leader: true, seed: true });
    const b = client([rb], { start: false });
    const link = linkDocs(a.doc, b.doc);
    a.start();
    b.start();
    return { a, b, ra, rb, link };
}

// A plugin binder is released when its control is gone.
{
    const binds = [];
    let cleanups = 0;
    fieldRegistry.own('test:map', {
        bind(api) {
            binds.push(api);
            return () => cleanups++;
        },
    });
    const renderer = fakeRenderer({ fields: { map: { lat: 1 }, other: 'x' } }, [
        { path: ['fields', 'map'], component: 'test:map', writable: true },
        { path: ['fields', 'other'], component: 'craft:dropdown', writable: true },
    ]);
    const { form, check } = client([renderer], { leader: true });
    assert.equal(binds.length, 1, 'the binder runs for the control');
    assert.deepEqual(binds[0].read(), { lat: 1 });

    // The value is gone (a member deleted the Matrix block that held the field).
    delete renderer.tree.fields.map;
    const api = binds[0];
    api.write({ lat: 2 });
    assert.equal(renderer.calls.length, 0, 'a write to a dead control does nothing');
    assert.equal(api.read(), undefined, 'a read of a dead control gives nothing');

    check();
    assert.equal(cleanups, 1, 'the next check releases the binder');
    assert.equal(form.control(['fields', 'map']), null, 'the control is gone');
    api.write({ lat: 3 });
    assert.equal(renderer.calls.length, 0, 'a write after the release does nothing');
    check();
    forms.splice(forms.indexOf(form), 1);
    form.destroy();
    assert.equal(cleanups, 1, 'the binder is released once');
}

// A plugin binder still reads and writes after the next scan.
// Each scan finds new control objects for the same paths. The binder must keep working: it holds the
// control of its key, not one object of the first scan.
{
    const binds = [];
    fieldRegistry.own('test:pin', {
        bind(api) {
            binds.push(api);
        },
    });
    const renderer = fakeRenderer({ fields: { pin: { on: false } } }, [
        { path: ['fields', 'pin'], component: 'test:pin', writable: true },
    ]);
    const { form, scan } = client([renderer], { leader: true });
    assert.equal(binds.length, 1, 'the binder runs for the control');
    scan();
    scan();
    assert.equal(binds.length, 1, 'a scan does not bind the same control again');
    assert.deepEqual(binds[0].read(), { on: false }, 'the binder reads after a scan');
    binds[0].write({ on: true });
    assert.deepEqual(renderer.tree.fields.pin, { on: true }, 'the binder writes after a scan');
    forms.splice(forms.indexOf(form), 1);
    form.destroy();
}

// The client that joins takes the room's values: Yjs wins.
{
    const { a, b, ra, rb } = twoClients();
    assert.equal(rb.tree.title, 'Hello', 'b takes the title of the room');
    assert.equal(rb.tree.fields.color, 'red', 'b takes the value of the room');
    assert.deepEqual(rb.tree.fields.when, ra.tree.fields.when);
    assert.ok(b.form.status().every((s) => s.equal), `b equals Yjs: ${JSON.stringify(b.form.status())}`);
    assert.ok(a.form.status().every((s) => s.equal));
    assert.deepEqual(b.form.status().map((s) => s.kind), ['text', 'value', 'value']);
}

// Both clients type in the same text at the same time: the characters merge.
{
    const { a, b, ra, rb, link } = twoClients();
    link.pause();
    ra.tree.title = 'Hello world';
    rb.tree.title = 'Oh Hello';
    a.check();
    b.check();
    link.flush();
    assert.equal(ra.tree.title, 'Oh Hello world', 'a has both edits');
    assert.equal(rb.tree.title, 'Oh Hello world', 'b has both edits');
    // The remote text is written with setValue: no new field layout for each keystroke.
    assert.ok(rb.calls.some(([name, path]) => name === 'setValue' && path[0] === 'title'));
}

// Both clients change different parts of one value at the same time: both parts stay.
{
    const { a, b, ra, rb, link } = twoClients();
    link.pause();
    ra.tree.fields.when = { ...ra.tree.fields.when, date: '2027-03-14' };
    rb.tree.fields.when = { ...rb.tree.fields.when, time: '09:30' };
    a.check();
    b.check();
    link.flush();
    const expected = { date: '2027-03-14', time: '09:30', timezone: 'UTC' };
    assert.deepEqual(ra.tree.fields.when, expected, 'a has both parts');
    assert.deepEqual(rb.tree.fields.when, expected, 'b has both parts');
    // The same part: the last writer wins, and both clients end with the same value.
    link.pause();
    ra.tree.fields.color = 'green';
    rb.tree.fields.color = 'yellow';
    a.check();
    b.check();
    link.flush();
    assert.equal(ra.tree.fields.color, rb.tree.fields.color, `same value on both: ${ra.tree.fields.color}`);
    assert.ok(['green', 'yellow'].includes(ra.tree.fields.color));
}

// The renderer can normalize a value it gets. The next check does not send that form back.
{
    const ra = page('Hello', 'red');
    const rb = page('Hello', 'red');
    // b's renderer stores colors in upper case.
    const writeValue = rb.exposed.writeValue;
    rb.exposed.writeValue = (path, next) => writeValue(path, typeof next.value === 'string' ? { ...next, value: next.value.toUpperCase() } : next);
    const a = client([ra], { start: false, leader: true, seed: true });
    const b = client([rb], { start: false });
    linkDocs(a.doc, b.doc);
    a.start();
    b.start();
    ra.tree.fields.color = 'green';
    a.check();
    assert.equal(rb.tree.fields.color, 'GREEN', 'b shows its own form of the value');
    const updates = [];
    b.doc.on('update', (update, origin) => origin === b.origin && updates.push(update));
    b.check();
    assert.equal(updates.length, 0, 'b sends nothing back');
    assert.equal(ra.tree.fields.color, 'green');
}

// Only one client may create the Y.Text of a field that the room lacks.
{
    const ra = page('Hello', 'red');
    const rb = page('Other', 'red');
    const a = client([ra], { start: false });
    const b = client([rb], { start: false });
    linkDocs(a.doc, b.doc);
    a.start();
    b.start();
    assert.equal(a.doc.getMap('form-text').size, 0, 'no client that is not the leader or the seed makes a Y.Text');
    ra.tree.title = 'Hello!';
    a.check();
    assert.equal(rb.tree.title, 'Other', 'and a local change of the text waits for the room');
}

// A client that becomes the leader later (the old one left, a slideout's tie-break ended) creates the
// Y.Text that the room lacks with its next check.
{
    const ra = page('Hello', 'red');
    const rb = page('Hello', 'red');
    const a = client([ra], { start: false });
    const b = client([rb], { start: false });
    linkDocs(a.doc, b.doc);
    a.start();
    b.start();
    a.check();
    assert.equal(a.doc.getMap('form-text').size, 0, 'not the leader: no Y.Text');
    a.session.awareness.isLeader = () => true;
    a.session.awareness.mayFill = () => true;
    a.check();
    assert.equal(b.doc.getMap('form-text').get('["title"]')?.toString(), 'Hello', 'the new leader creates it, once');
    ra.tree.title = 'Hello!';
    a.check();
    assert.equal(rb.tree.title, 'Hello!', 'and the text syncs from then on');
}

// applyStored writes stored values into the form and sends them to the room.
{
    const { a, ra, rb } = twoClients();
    const result = a.form.applyStored([
        { path: ['title'], value: 'Stored title' },
        { path: ['fields', 'color'], value: 'black' },
        { path: ['fields', 'missing'], value: 1 },
    ]);
    assert.deepEqual(result.skipped, [['fields', 'missing']]);
    assert.equal(ra.tree.title, 'Stored title');
    assert.equal(rb.tree.title, 'Stored title', 'the stored text reaches the room at once');
    assert.equal(ra.tree.fields.color, 'black');
    a.check();
    assert.equal(rb.tree.fields.color, 'black', 'the stored value reaches the room with the next check');
}

{
    const MATRIX = ['fields', 'matrix'];
    const block = (text) => ({ type: 'textBlock', enabled: true, enabledForSite: true, title: null, fields: { body: text } });
    const matrixPage = () =>
        fakeRenderer({ fields: { matrix: { sortOrder: ['u1', 'u2'], entries: { u1: block('one'), u2: block('two') } } } }, [
            { path: MATRIX, component: 'craft:nested-element-blocks', writable: true, uis: ['u1', 'u2'].map((uid) => ({ nodes: [{ control: { path: [...MATRIX, 'entries', uid, 'fields', 'body'], component: 'craft:text', writable: true } }] })) },
        ]);
    const ra = matrixPage();
    const rb = matrixPage();
    const a = client([ra], { start: false, leader: true, seed: true });
    const b = client([rb], { start: false });
    const link = linkDocs(a.doc, b.doc);
    a.start();
    b.start();
    assert.deepEqual(b.form.status().map((s) => s.kind), ['blocks', 'text', 'text']);

    // a adds a block: b gets it with the snapshot of its fields, and a server refresh of the field.
    ra.tree.fields.matrix = { sortOrder: ['u1', 'u3', 'u2'], entries: { ...ra.tree.fields.matrix.entries, u3: block('three') } };
    a.check();
    assert.deepEqual(rb.tree.fields.matrix.sortOrder, ['u1', 'u3', 'u2'], 'b has the new block in its place');
    assert.equal(rb.tree.fields.matrix.entries.u3.fields.body, 'three', 'with its fields');
    const refresh = rb.calls.findLast(([name]) => name === 'setValues');
    assert.equal(refresh?.[1][0].refreshable, true, 'the field asks the server for the new layout');

    // b deletes u1 while a types in it. b's control of u1 is gone: the text must not add u1 again.
    link.pause();
    const U1_BODY = JSON.stringify([...MATRIX, 'entries', 'u1', 'fields', 'body']);
    const U1_LEAF = JSON.stringify([...MATRIX, 'entries', 'u1', 'fields', 'color']) + SEP + JSON.stringify(['#gen']);
    const U2_LEAF = JSON.stringify([...MATRIX, 'entries', 'u2', 'fields', 'color']) + SEP + JSON.stringify(['#gen']);
    for (const name of [U1_LEAF, U2_LEAF]) b.doc.transact(() => b.doc.getMap('form-values').set(name, '1'), 'test');
    assert.equal(b.doc.getMap('form-text').has(U1_BODY), true);
    const { u1, ...rest } = rb.tree.fields.matrix.entries;
    rb.tree.fields.matrix = { sortOrder: ['u3', 'u2'], entries: rest };
    ra.tree.fields.matrix.entries.u1.fields.body = 'one more';
    b.check();
    a.check();
    link.flush();
    assert.equal(rb.tree.fields.matrix.entries.u1, undefined, 'b does not add the deleted block again');
    assert.deepEqual(ra.tree.fields.matrix.sortOrder, ['u3', 'u2'], 'a gets the delete');
    assert.equal(b.form.control([...MATRIX, 'entries', 'u1', 'fields', 'body']), null, "b's check dropped the control");
    // The texts and the leaves of the deleted block leave the room; those of the other blocks stay.
    a.check();
    for (const { doc } of [a, b]) {
        assert.equal(doc.getMap('form-text').has(U1_BODY), false, 'the text of the deleted block is gone');
        assert.equal(doc.getMap('form-values').has(U1_LEAF), false, 'the leaves of the deleted block are gone');
        assert.equal(doc.getMap('form-values').has(U2_LEAF), true);
        assert.equal(doc.getMap('form-text').has(JSON.stringify([...MATRIX, 'entries', 'u2', 'fields', 'body'])), true);
    }
}

// Each synced text has an undo of the user's own changes. A fill of the field at the join is no
// step; the form destroys its undo managers (a manager listens to every transaction of the doc).
{
    const { a, b, ra, rb } = twoClients();
    const listeners = () => a.doc._observers.get('afterTransaction')?.size ?? 0;
    const before = listeners();
    const steps = (c) => c.form.status().find((s) => s.kind === 'text').steps;
    assert.deepEqual(steps(a), { undo: 0, redo: 0 }, 'the fill at the join is no undo step');
    ra.tree.title = 'Hello!';
    a.check();
    assert.deepEqual(steps(a), { undo: 1, redo: 0 }, "the user's change is an undo step");
    assert.deepEqual(steps(b), { undo: 0, redo: 0 }, "another member's change is no step for b");
    assert.equal(rb.tree.title, 'Hello!');
    assert.equal(listeners(), before + 1, "the user's first edit makes the undo of the text");
    // A stored value from outside the room is no step, and the earlier steps go.
    a.form.applyStored([{ path: ['title'], value: 'Stored' }]);
    assert.deepEqual(steps(a), { undo: 0, redo: 0 }, 'a stored value removes the own steps');
    // The stored value comes to b as a remote change. The page of b removes the steps of the paths of
    // the outside change; the steps of other texts stay, and the text takes new steps.
    rb.tree.title = 'Stored?';
    b.check();
    assert.deepEqual(steps(b), { undo: 1, redo: 0 }, 'b has a step of its own');
    a.form.applyStored([{ path: ['title'], value: 'Stored again' }]);
    assert.equal(rb.tree.title, 'Stored again', 'b takes the stored value');
    assert.deepEqual(steps(b), { undo: 1, redo: 0 }, 'a remote change alone keeps the steps of b');
    b.form.clearUndo([['fields', 'color'], ['fields', 'none']]);
    assert.deepEqual(steps(b), { undo: 1, redo: 0 }, 'an outside change of other paths keeps the steps of b');
    b.form.clearUndo([['title']]);
    assert.deepEqual(steps(b), { undo: 0, redo: 0 }, 'the outside change removes the steps of b');
    rb.tree.title = 'Stored again!';
    b.check();
    assert.deepEqual(steps(b), { undo: 1, redo: 0 }, 'the next change of b is a step again');
    assert.equal(ra.tree.title, 'Stored again!');
    a.form.destroy();
    forms.splice(forms.indexOf(a.form), 1);
    assert.equal(listeners(), before, 'destroy() removes the undo of the text');
}

// One control that fails at the join does not stop the others: a value with a broken leaf in the room
// comes before the title, and the title still takes the room's text.
{
    const renderer = fakeRenderer({ title: 'Old title', fields: { color: 'red' } }, [
        { path: ['fields', 'color'], component: 'craft:dropdown', writable: true },
        { path: ['title'], component: 'craft:text', writable: true },
    ]);
    const c = client([renderer], { start: false });
    c.doc.getMap('form-values').set(JSON.stringify(['fields', 'color']) + SEP + JSON.stringify(['#gen']), 'not JSON');
    c.doc.getMap('form-text').set(JSON.stringify(['title']), new Y.Text('Room title'));
    const warn = console.warn;
    const warnings = [];
    console.warn = (...args) => warnings.push(args);
    try {
        c.start();
    } finally {
        console.warn = warn;
    }
    assert.equal(renderer.tree.title, 'Room title', 'the title after the broken value joins');
    assert.equal(warnings.length, 1, 'the broken control gives a warning');
    // The broken control is out of the binding: the check does not write its page value into the room.
    renderer.tree.fields.color = 'green';
    console.warn = (...args) => warnings.push(args);
    try {
        c.check();
    } finally {
        console.warn = warn;
    }
    assert.equal(warnings.length, 1, 'a check that fails to join it again does not warn again');
    assert.equal(c.form.control(['fields', 'color']), null);
    assert.deepEqual([...c.doc.getMap('form-values').keys()], [JSON.stringify(['fields', 'color']) + SEP + JSON.stringify(['#gen'])], 'the room has only the broken leaf');
    // The room's value is good again: the next check joins the control.
    c.doc.transact(() => c.doc.getMap('form-values').clear(), 'remote');
    c.check();
    assert.notEqual(c.form.control(['fields', 'color']), null, 'the check joins the control again');
    assert.ok(c.doc.getMap('form-values').size > 0, 'the joined control fills the room');
}

// A broken leaf that comes after the join: the value warns once, and the other controls go on.
{
    const renderer = fakeRenderer({ title: 'Hello', fields: { color: 'red' } }, [
        { path: ['fields', 'color'], component: 'craft:dropdown', writable: true },
        { path: ['title'], component: 'craft:text', writable: true },
    ]);
    const c = client([renderer], { leader: true, seed: true });
    const warn = console.warn;
    const warnings = [];
    console.warn = (...args) => warnings.push(args);
    try {
        for (const value of ['not JSON', 'still not JSON']) {
            c.doc.transact(() => c.doc.getMap('form-values').set(JSON.stringify(['fields', 'color']) + SEP + JSON.stringify(['#gen']), value), 'remote');
        }
    } finally {
        console.warn = warn;
    }
    assert.equal(warnings.length, 1, 'one warning for the broken value');
    renderer.tree.title = 'Hello!';
    c.check();
    assert.equal(c.doc.getMap('form-text').get(JSON.stringify(['title'])).toString(), 'Hello!', 'the title still syncs');
}

// A rebase after a save: one card list whose request fails does not stop the rebase of the others.
{
    const manager = (fieldId) => ({ ownerId: 1, fieldId, attribute: `f${fieldId}`, elementType: 'Entry' });
    const renderer = fakeRenderer({ fields: { one: [], two: [] } }, [
        { path: ['fields', 'one'], component: 'craft:nested-elements', writable: true, props: { manager: manager(1) } },
        { path: ['fields', 'two'], component: 'craft:nested-elements', writable: true, props: { manager: manager(2) } },
    ]);
    const c = client([renderer]);
    c.session.context.craft = { actionUrl: 'https://cms.test/actions', csrfTokenValue: 't' };
    const answers = [{}, { ids: [7, 8] }];
    const fetch = globalThis.fetch;
    const location = globalThis.location;
    const warn = console.warn;
    globalThis.location = { href: 'https://cms.test/admin' };
    globalThis.fetch = async () => ({ ok: true, json: async () => answers.shift() });
    const warnings = [];
    console.warn = (...args) => warnings.push(args);
    try {
        await c.form.rebaseCards({});
    } finally {
        globalThis.fetch = fetch;
        globalThis.location = location;
        console.warn = warn;
    }
    assert.equal(warnings.length, 1, 'the first list warns');
    assert.deepEqual(JSON.parse(c.doc.getMap('form-structure').get(JSON.stringify(['fields', 'two']))).ids, ['7', '8'], 'the second list is rebased');
}

// A kept changed copy takes the place of its card in the room's list, so the list keeps its length. The
// room must get the list with the copy, and the server must not delete the copy from the draft.
{
    const KEY = JSON.stringify(['fields', 'cards']);
    const renderer = fakeRenderer({ fields: { cards: [] } }, [
        { path: ['fields', 'cards'], component: 'craft:nested-elements', writable: true, props: { manager: { ownerId: 1, fieldId: 5, attribute: 'f5', elementType: 'Entry' } } },
    ]);
    const c = client([renderer]);
    c.session.context.craft = { actionUrl: 'https://cms.test/actions', csrfTokenValue: 't' };
    const fetch = globalThis.fetch;
    const location = globalThis.location;
    globalThis.location = { href: 'https://cms.test/admin' };
    const requests = [];
    globalThis.fetch = async (url, init) => {
        requests.push([String(url).split('/').at(-1), JSON.parse(init.body).ids]);
        // The rebase: card 11 is the user's changed copy of card 1, which the save did not see.
        return { ok: true, json: async () => (String(url).endsWith('rebase') ? { ids: [11, 2, 3], kept: [11], copies: { 11: 1 } } : {}) };
    };
    try {
        await c.form.rebaseCards({});
        const structures = c.doc.getMap('form-structure');
        // The rebased list of another member arrives: it has card 1, not the copy.
        c.doc.transact(() => structures.set(KEY, JSON.stringify({ ids: ['1', '2', '3'], token: 'other' })), 'remote');
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.deepEqual(JSON.parse(structures.get(KEY)).ids, ['11', '2', '3'], 'the room gets the list with the kept copy');
        assert.deepEqual(requests.at(-1), ['adopt', [11, 2, 3]], 'the draft keeps the copy');
    } finally {
        globalThis.fetch = fetch;
        globalThis.location = location;
    }
}

// The props of a value control.
// Craft merges every prop of a write into the control, and draws some props as HTML (the column
// headings of a Table, the thumbs of relation chips). A member with a changed script puts such props in
// the room.
{
    const nodes = () => [
        { path: ['fields', 'table'], component: 'craft:table', writable: true, props: { columns: { col1: { heading: 'Name' } } } },
        { path: ['fields', 'related'], component: 'craft:element-select', writable: true, valueProps: ['elements', 'elementType'], props: { elementType: 'Entry', elements: [], limit: 1 } },
    ];
    const tree = () => ({ fields: { table: [{ col1: 'a' }], related: [] } });
    const ra = fakeRenderer(tree(), nodes());
    const rb = fakeRenderer(tree(), nodes());
    const a = client([ra], { start: false, leader: true, seed: true });
    const b = client([rb], { start: false });
    linkDocs(a.doc, b.doc);
    a.start();
    b.start();
    const script = '<img src=x onerror=alert(1)>';
    const leaf = (path) => JSON.stringify(path) + SEP + JSON.stringify(['#props']);
    a.doc.transact(() => {
        a.doc.getMap('form-values').set(leaf(['fields', 'table']), JSON.stringify({ columns: { col1: { headingHtml: script } } }));
        a.doc.getMap('form-values').set(leaf(['fields', 'related']), JSON.stringify({ elements: [{ id: 7, label: 'Seven', thumbHtml: script }], elementType: 'Entry', limit: 99 }));
    }, a.origin);
    // A props leaf alone is no change: the value changes in the next update.
    ra.tree.fields.table[0].col1 = 'b';
    ra.tree.fields.related = [7];
    a.check();
    assert.deepEqual(rb.tree.fields.table, [{ col1: 'b' }], 'b takes the table value');
    assert.deepEqual(rb.tree.fields.related, [7], 'b takes the relation value');
    const writes = rb.calls.filter(([name]) => name === 'writeValue');
    assert.equal(writes.length, 2, 'b writes both values');
    for (const [, path, next] of writes) assert.equal(next.props, undefined, `no props from the room reach ${path.join('.')}`);
    assert.ok(!JSON.stringify(rb.props.payload.nodes).includes('onerror'), 'the controls of b have no script');
    // The page of b sends no props, and its next change takes the leaf out of the room.
    rb.tree.fields.related = [7, 8];
    b.check();
    assert.deepEqual(ra.tree.fields.related, [7, 8], 'a takes the value of b');
    assert.ok(![...a.doc.getMap('form-values').keys()].some((name) => name === leaf(['fields', 'related'])), 'the props leaf is gone');
}

// A write of the page's own props (a stored value, a plugin's binder) passes only the props that the
// control names in `valueProps`.
{
    const binds = [];
    fieldRegistry.own('test:related', { bind: (api) => void binds.push(api) });
    const renderer = fakeRenderer({ fields: { related: [1] } }, [
        { path: ['fields', 'related'], component: 'test:related', writable: true, valueProps: ['elements'], props: { elements: [{ id: 1, label: 'One' }], limit: 1 } },
    ]);
    const c = client([renderer], { leader: true });
    const control = c.form.control(['fields', 'related']);
    control.renderer.exposed.readValue = () => ({ value: [1], props: { elements: [{ id: 1, label: 'One' }], limit: 99, __proto__: { columns: {} } } });
    binds[0].write([2]);
    assert.deepEqual(renderer.calls.at(-1), ['writeValue', ['fields', 'related'], { value: [2], props: { elements: [{ id: 1, label: 'One' }] } }]);
}

// A control that leaves the form.
// The binding keeps nothing for its key: no observer of its Y.Text, no undo. A control that comes back
// joins the room again.
{
    const ra = page('Hello', 'red');
    const rb = page('Hello', 'red');
    const a = client([ra], { start: false, leader: true, seed: true });
    const b = client([rb], { start: false });
    linkDocs(a.doc, b.doc);
    a.start();
    b.start();
    const ytext = b.doc.getMap('form-text').get(JSON.stringify(['title']));
    let unobserved = 0;
    const unobserve = ytext.unobserve.bind(ytext);
    ytext.unobserve = (fn) => (unobserved++, unobserve(fn));
    rb.tree.title = 'Hello!';
    b.check();
    assert.equal(b.form.status()[0].steps.undo, 1, 'the edit of b is an undo step');
    const nodes = rb.props.payload.nodes;
    rb.props.payload.nodes = nodes.slice(1);
    b.scan();
    assert.equal(unobserved, 1, 'the text of the control has no observer');
    ra.tree.title = 'Hello again';
    a.check();
    assert.equal(rb.tree.title, 'Hello!', 'a change of the room does not reach a control that left');
    rb.props.payload.nodes = nodes;
    b.scan();
    assert.equal(rb.tree.title, 'Hello again', 'the control takes the room text when it comes back');
    assert.equal(b.form.status().find((s) => s.kind === 'text').steps.undo, 0, 'without the undo steps from before');
    ra.tree.title = 'Hello once more';
    a.check();
    assert.equal(rb.tree.title, 'Hello once more', 'and it syncs again');
}

// A protected field after the session.
// The binding makes the box of a protected field inert. After the session the user edits alone, and the
// page stays: destroy() must open the box again.
{
    const box = { inert: false, isConnected: true, dataset: { uiControlPath: JSON.stringify(['title']) }, closest: () => null };
    const querySelectorAll = document.querySelectorAll;
    document.querySelectorAll = (selector) => (selector.includes(CSS.escape(box.dataset.uiControlPath)) ? [box] : []);
    try {
        const c = client([page('Hello', 'red')], { leader: true, seed: true, protects: (key) => (key === 'title' ? 'readonly' : null) });
        assert.equal(box.inert, true, 'the protected field is inert in the session');
        forms.splice(forms.indexOf(c.form), 1);
        c.form.destroy();
        assert.equal(box.inert, false, 'and not after it');
    } finally {
        document.querySelectorAll = querySelectorAll;
    }
}

// Keys of the room that a member with a changed script wrote.
// A Matrix entry without fields gets them from the keys of the room's text and value maps. A key with
// `__proto__` in its path must not reach Object.prototype, and a key that is not JSON must not stop the
// field.
{
    const MATRIX = ['fields', 'matrix'];
    const matrixPage = () =>
        fakeRenderer({ fields: { matrix: { sortOrder: ['u1'], entries: { u1: { type: 'textBlock', enabled: true, enabledForSite: true, title: null, fields: { body: 'one' } } } } } }, [
            { path: MATRIX, component: 'craft:nested-element-blocks', writable: true },
        ]);
    const ra = matrixPage();
    const rb = matrixPage();
    const a = client([ra], { start: false, leader: true, seed: true });
    const b = client([rb], { start: false });
    linkDocs(a.doc, b.doc);
    a.start();
    b.start();
    const key = (...rest) => JSON.stringify([...MATRIX, 'entries', 'evil', ...rest]);
    const warn = console.warn;
    const warnings = [];
    console.warn = (...args) => warnings.push(args);
    try {
        a.doc.transact(() => {
            const texts = a.doc.getMap('form-text');
            texts.set(key('__proto__', 'polluted'), new Y.Text('yes'));
            texts.set(key(['__proto__'], 'polluted'), new Y.Text('yes'));
            texts.set(key('constructor', 'prototype', 'polluted'), new Y.Text('yes'));
            texts.set(key('fields', 'body'), new Y.Text('live'));
            texts.set(key('fields').slice(0, -1) + ',not JSON', new Y.Text('x'));
            a.doc.getMap('form-values').set(key('fields').slice(0, -1) + ',not JSON' + SEP + JSON.stringify(['#gen']), '"g"');
            const entry = new Y.Map();
            a.doc.getMap('form-blocks').get(JSON.stringify(MATRIX)).set('evil', entry);
            entry.set('t', 'textBlock');
            entry.set('o', 'z');
        });
    } finally {
        console.warn = warn;
    }
    assert.equal({}.polluted, undefined, 'Object.prototype has no new key');
    assert.equal(Object.polluted, undefined, 'the Object constructor has no new key');
    assert.deepEqual(warnings, [], 'the Matrix field does not fail');
    assert.deepEqual(rb.tree.fields.matrix.sortOrder, ['u1', 'evil'], 'b gets the entry');
    assert.deepEqual(rb.tree.fields.matrix.entries.evil.fields, { body: 'live' }, 'with the live fields of its good keys');
}

for (const form of forms) form.destroy();
console.log('form: all checks passed');
