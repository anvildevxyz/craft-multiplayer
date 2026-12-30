// Unit test for protected fields: the path rules (resources/js/policy.js), and the form binding of a
// member with a protected field (resources/js/fields.js), with the fake renderers of form-harness.mjs.
// Run: node tests/unit/policy.test.mjs

import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { installDom, fakeRenderer, fakeSession, linkDocs } from './form-harness.mjs';
import { covers, fieldKey, protectionOf } from '../../resources/js/policy.js';

const dom = installDom();
const { bindForm } = await import('../../resources/js/fields.js');

{
    assert.equal(fieldKey('page', ['fields', 'summary']), 'fields.summary');
    assert.equal(fieldKey('element:12', ['fields', 'body']), 'element:12|fields.body');

    assert.ok(covers('fields.summary', 'fields.summary'), 'a path covers itself');
    assert.ok(covers('fields.blocks', 'fields.blocks.entries.a1.fields.body'), 'a path covers the keys below it');
    assert.ok(!covers('fields.summary', 'fields.summaryOld'), 'a part must match in full');
    assert.ok(!covers('fields.blocks.entries.a1', 'fields.blocks'), 'a path does not cover the keys above it');
    assert.ok(covers('fields.blocks.entries.*.fields.body', 'fields.blocks.entries.a1.fields.body'), '* is any one part');
    assert.ok(!covers('fields.blocks.entries.*.fields.body', 'fields.blocks.entries.a1.fields.title'));
    assert.ok(covers('fields.m.entries.*.**.fields.deep', 'fields.m.entries.a.fields.deep'), '** can be no part');
    assert.ok(covers('fields.m.entries.*.**.fields.deep', 'fields.m.entries.a.fields.m.entries.b.fields.deep'), '** can be many parts');
    assert.ok(!covers('fields.m.entries.*.**.fields.deep', 'fields.m.entries.a.fields.m.entries.b.fields.other'));
    assert.ok(covers('element:*|fields.body', 'element:12|fields.body'), 'element:* is any slideout');
    assert.ok(!covers('element:*|fields.body', 'fields.body'), 'a slideout path does not cover the page');
    assert.ok(!covers('fields.body', 'element:12|fields.body'), 'a page path does not cover a slideout');

    const policy = { 'fields.a': 'readonly', 'fields.a.fields.b': 'hidden' };
    assert.equal(protectionOf(policy, 'fields.a'), 'readonly');
    assert.equal(protectionOf(policy, 'fields.a.fields.b'), 'hidden', 'hidden wins');
    assert.equal(protectionOf(policy, 'fields.c'), null);
    assert.equal(protectionOf([], 'fields.c'), null, 'an empty list from the server protects nothing');
    assert.equal(protectionOf(null, 'fields.c'), null);
}

// The form of a member with a read-only field.

const NODES = [
    { path: ['title'], component: 'craft:text', writable: true },
    { path: ['fields', 'color'], component: 'craft:dropdown', writable: true, mode: 'readOnly' },
    { path: ['fields', 'note'], component: 'craft:text', writable: true, mode: 'readOnly' },
];
const page = (title, color, note) => fakeRenderer({ title, fields: { color, note } }, NODES);

function client(renderers, options) {
    const session = fakeSession(options);
    const form = bindForm(session, { origin: { source: 'test' } });
    const on = (fn) => () => (dom.useApp(renderers), fn());
    return { session, doc: session.doc, form, start: on(form.start), check: on(form.check) };
}

const readOnlyFields = (key) => (key === 'fields.color' || key === 'fields.note' ? 'readonly' : null);
const leaves = (doc) => [...doc.getMap('form-values').keys()].map((name) => name.split('\u001f')[0]);

// The seed has the fields protected: it fills only the other fields.
{
    const editor = client([page('Hello', 'red', 'Note of the editor')], { leader: true, seed: true, protects: readOnlyFields });
    editor.start();
    assert.deepEqual(leaves(editor.doc), [], 'the seed does not fill a protected value field');
    assert.deepEqual([...editor.doc.getMap('form-text').keys()], ['["title"]'], 'the seed fills only the open text field');
    editor.form.destroy();
}

// A member who may change the fields fills them; the protected member shows them and never writes them.
{
    const re = page('Hello', 'red', 'Old note');
    const ra = page('Hello', 'blue', 'Note of the admin');
    const editor = client([re], { leader: true, seed: true, protects: readOnlyFields });
    const admin = client([ra], {});
    linkDocs(editor.doc, admin.doc);
    editor.start();
    admin.start();
    assert.equal(re.tree.fields.color, 'blue', "the editor's form shows the room's value of the read-only field");

    let writes = 0;
    editor.doc.on('update', (update, origin) => {
        if (origin?.source === 'test') writes++;
    });
    re.tree.fields.color = 'green';
    re.tree.fields.note = 'Changed by a script';
    editor.check();
    assert.equal(writes, 0, 'a local change of a protected field does not go to the room');
    assert.equal(admin.form.read(['fields', 'color']).value, 'blue');

    re.tree.title = 'Hello world';
    editor.check();
    assert.equal(writes, 1, 'the other fields stay open');
    assert.equal(admin.form.read(['title']).value, 'Hello world');
    editor.form.destroy();
    admin.form.destroy();
}

// The seed has the title protected: the leader among the members who may change it fills it.
{
    const editor = client([page('Hello', 'red', 'x')], { seed: true, leader: true, protects: (key) => (key === 'title' ? 'readonly' : null) });
    const admin = client([page('Hello', 'red', 'x')], { fills: (scopeId, key) => key === 'title' });
    linkDocs(editor.doc, admin.doc);
    editor.start();
    assert.equal(editor.doc.getMap('form-text').has('["title"]'), false, 'the protected seed does not fill the title');
    admin.start();
    assert.equal(admin.doc.getMap('form-text').get('["title"]')?.toString(), 'Hello', 'the leader among the others fills it');
    editor.form.destroy();
    admin.form.destroy();
}

// A Matrix entry from the room reaches the form of a member without the fields hidden for them.
{
    const MATRIX = ['fields', 'matrix'];
    const block = (body, secret) => ({ type: 'textBlock', enabled: true, enabledForSite: true, title: null, fields: secret === undefined ? { body } : { body, secret } });
    const control = (uid, handle) => ({ control: { path: [...MATRIX, 'entries', uid, 'fields', handle], component: 'craft:text', writable: true } });
    const matrixPage = (handles, secret) =>
        fakeRenderer({ fields: { matrix: { sortOrder: ['u1'], entries: { u1: block('one', secret) } } } }, [
            { path: MATRIX, component: 'craft:nested-element-blocks', writable: true, uis: [{ nodes: handles.map((handle) => control('u1', handle)) }] },
        ]);
    const ra = matrixPage(['body', 'secret'], 'key 1');
    // The server does not draw the hidden field for the editor.
    const re = matrixPage(['body']);
    const hidden = (key) => (/^fields\.matrix\.entries\.[^.]+\.(fields\.secret|title)$/.test(key) ? 'hidden' : null);
    const admin = client([ra], { leader: true, seed: true });
    const editor = client([re], { protects: hidden });
    linkDocs(admin.doc, editor.doc);
    admin.start();
    editor.start();

    ra.tree.fields.matrix = { sortOrder: ['u1', 'u2'], entries: { ...ra.tree.fields.matrix.entries, u2: { ...block('two', 'key 2'), title: 'Title 2' } } };
    admin.check();
    assert.deepEqual(re.tree.fields.matrix.sortOrder, ['u1', 'u2'], 'the editor gets the new entry');
    assert.deepEqual(re.tree.fields.matrix.entries.u2.fields, { body: 'two' }, 'without the hidden field');
    assert.equal(re.tree.fields.matrix.entries.u2.title, undefined, 'without the hidden title');

    // An entry that arrives without fields gets them from the room later: also without the hidden field.
    ra.tree.fields.matrix = { sortOrder: ['u1', 'u2', 'u3'], entries: { ...ra.tree.fields.matrix.entries, u3: { type: 'textBlock', enabled: true, enabledForSite: true, title: null } } };
    admin.check();
    assert.equal(re.tree.fields.matrix.entries.u3.fields, undefined, 'the entry has no fields yet');
    const texts = admin.doc.getMap('form-text');
    admin.doc.transact(() => {
        for (const [handle, text] of [['body', 'three'], ['secret', 'key 3']]) texts.set(JSON.stringify([...MATRIX, 'entries', 'u3', 'fields', handle]), new Y.Text(text));
    });
    editor.check();
    assert.deepEqual(re.tree.fields.matrix.entries.u3.fields, { body: 'three' }, 'the live fields come without the hidden one');
    for (const secret of ['key 2', 'key 3', 'Title 2']) assert.equal(JSON.stringify(re.calls).includes(secret), false, `"${secret}" never reaches the editor's form`);
    admin.form.destroy();
    editor.form.destroy();
}

// The first values of a new Matrix entry (its snapshot in the model) do not bring a field that is
// protected for the member who wrote them: the UpdateGuard counts them as the Matrix field.
{
    const MATRIX = ['fields', 'matrix'];
    const control = (uid, handle) => ({ control: { path: [...MATRIX, 'entries', uid, 'fields', handle], component: 'craft:text', writable: true } });
    const entry = (fields) => ({ type: 'textBlock', enabled: true, enabledForSite: true, title: null, fields });
    const matrixPage = () =>
        fakeRenderer({ fields: { matrix: { sortOrder: ['u1'], entries: { u1: entry({ body: 'one', secret: 's1' }) } } } }, [
            { path: MATRIX, component: 'craft:nested-element-blocks', writable: true, uis: [{ nodes: [control('u1', 'body'), control('u1', 'secret')] }] },
        ]);
    const re = matrixPage();
    const ra = matrixPage();
    const editor = client([re], { leader: true, seed: true });
    const secretOfEditor = { 'fields.matrix.entries.*.fields.secret': 'readonly' };
    const admin = client([ra], { policyOfClient: (id) => (id === editor.doc.clientID ? secretOfEditor : null) });
    linkDocs(editor.doc, admin.doc);
    editor.start();
    admin.start();
    re.tree.fields.matrix = { sortOrder: ['u1', 'u2'], entries: { ...re.tree.fields.matrix.entries, u2: entry({ body: 'two', secret: 'forged' }) } };
    editor.check();
    assert.deepEqual(ra.tree.fields.matrix.entries.u2.fields, { body: 'two' }, "the admin's form takes the new entry without the editor's protected field");
    editor.form.destroy();
    admin.form.destroy();
}

console.log('policy: all checks passed');
