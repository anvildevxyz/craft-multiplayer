// Unit tests for the stored values of the native fields of an outside change, in the form binding
// (resources/js/fields.js, form-values.js) with fake renderers: see form-harness.mjs.
// Run: node tests/unit/stored.test.mjs

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { installDom, fakeRenderer, fakeSession, linkDocs } from './form-harness.mjs';

const dom = installDom();
const { bindForm } = await import('../../resources/js/fields.js');

const forms = [];
after(() => forms.forEach((form) => form.destroy()));

function client(renderer, options = {}) {
    const session = fakeSession(options);
    const form = bindForm(session, { origin: { source: `stored-${forms.length}` } });
    forms.push(form);
    const on = (fn) => (...args) => (dom.useApp([renderer]), fn(...args));
    return { doc: session.doc, form, renderer, start: on(form.start), check: on(form.check), applyStored: on(form.applyStored), expectStored: on(form.expectStored) };
}

const person = (id, label) => ({ id, label, url: `/admin/users/${id}` });
/** The sidebar of an entry: the slug (Craft makes it from the title), the post date, the authors, the status. */
const sidebar = ({ slug = 'hello', autoGenerate, date = '2026-01-01', authors = [person(1, 'Ada')], enabled = true } = {}) =>
    fakeRenderer(
        { title: 'Hello', slug, postDate: { date, time: '10:00', timezone: 'UTC' }, authorIds: authors.map((a) => a.id), enabled },
        [
            { path: ['title'], component: 'craft:text', writable: true },
            { path: ['slug'], component: 'craft:slug', writable: true, props: { source: ['title'], ...(autoGenerate === false ? { autoGenerate: false } : {}) } },
            { path: ['postDate'], component: 'craft:date-time', writable: true },
            { path: ['authorIds'], component: 'craft:element-select', writable: true, valueProps: ['elements', 'elementType'], props: { elements: authors, elementType: 'User', limit: 5 } },
            { path: ['enabled'], component: 'craft:lightswitch', writable: true },
        ],
    );
const controlOf = (renderer, name) => renderer.props.payload.nodes.find((node) => node.control.path[0] === name).control;

/** Two clients in one room with the same form: a leads (it loads the stored values), b is another member. */
function room(options) {
    const a = client(sidebar(options), { leader: true, seed: true });
    const b = client(sidebar(options));
    linkDocs(a.doc, b.doc);
    a.start();
    b.start();
    return { a, b };
}

test('a stored date value goes whole into the form and the room: date, time and time zone', () => {
    const { a, b } = room();
    const stored = { date: '2020-01-01', time: '00:00', timezone: 'Europe/Zurich' };
    assert.deepEqual(a.applyStored([{ path: ['postDate'], value: stored }]).skipped, []);
    assert.deepEqual(a.renderer.tree.postDate, stored);
    a.check();
    assert.deepEqual(b.renderer.tree.postDate, stored, 'the other member gets each part');

    // A stored date that is empty: the parts of the old value go.
    a.applyStored([{ path: ['postDate'], value: null }]);
    a.check();
    assert.equal(b.renderer.tree.postDate, null);
});

test('a stored status goes into the form and the room', () => {
    const { a, b } = room();
    a.applyStored([{ path: ['enabled'], value: false }]);
    a.check();
    assert.equal(a.renderer.tree.enabled, false);
    assert.equal(b.renderer.tree.enabled, false);
});

test('the stored authors go into the form and the room as IDs: Craft loads the chips of new elements', () => {
    const { a, b } = room();
    a.applyStored([{ path: ['authorIds'], value: [2] }]);
    assert.deepEqual(a.renderer.tree.authorIds, [2]);
    // The write has the control's own value props, and no other prop.
    assert.deepEqual(a.renderer.calls.findLast(([name]) => name === 'writeValue')[2], { value: [2], props: { elements: [person(1, 'Ada')], elementType: 'User' } });
    a.check();
    assert.deepEqual(b.renderer.tree.authorIds, [2]);
    // The props never go into the room.
    assert.deepEqual(b.renderer.calls.findLast(([name]) => name === 'writeValue')[2], { value: [2] });
});

test('a stored slug ends the generation of the slug from the title, on each page', () => {
    const { a, b } = room();
    // Every page gets the `outside` message and expects the stored slug; the leader loads it.
    a.expectStored([['slug'], ['postDate']]);
    b.expectStored([['slug'], ['postDate']]);
    a.applyStored([{ path: ['slug'], value: 'chosen-slug' }, { path: ['postDate'], value: { date: '2020-01-01', time: '00:00', timezone: 'UTC' } }]);
    assert.equal(a.renderer.tree.slug, 'chosen-slug');
    assert.equal(controlOf(a.renderer, 'slug').props.autoGenerate, false, 'the page that loads the slug');
    a.check();
    assert.equal(b.renderer.tree.slug, 'chosen-slug');
    assert.equal(controlOf(b.renderer, 'slug').props.autoGenerate, false, 'a page that gets the slug from the room');
    // Only the Slug control gets the prop.
    for (const { renderer } of [a, b]) assert.equal(Object.hasOwn(controlOf(renderer, 'postDate').props ?? {}, 'autoGenerate'), false);
});

test('a page that has the stored slug already also ends the generation', () => {
    const { a, b } = room();
    b.expectStored([['slug']]);
    // The room's slug changes to a value and back, as a stored value that is the page's value.
    a.renderer.tree.slug = 'hello-2';
    a.check();
    assert.equal(controlOf(b.renderer, 'slug').props.autoGenerate, false);
    assert.equal(b.renderer.tree.slug, 'hello-2');
});

test('the wait for a stored slug ends with its first write', () => {
    const { a, b } = room();
    b.expectStored([['slug']]);
    a.renderer.tree.slug = 'first';
    a.check();
    const writes = () => b.renderer.calls.filter(([name, path]) => name === 'writeValue' && path[0] === 'slug');
    assert.deepEqual(writes().at(-1)[2], { value: 'first', props: { autoGenerate: false } });
    a.renderer.tree.slug = 'second';
    a.check();
    assert.deepEqual(writes().at(-1)[2], { value: 'second' }, 'the next write has only the value');
});

test('a slug from the room without an outside change keeps the generation', () => {
    const { a, b } = room();
    // A member types a title, and Craft makes the slug on that page.
    a.renderer.tree.slug = 'hello-world';
    a.check();
    assert.equal(b.renderer.tree.slug, 'hello-world');
    assert.equal(Object.hasOwn(controlOf(b.renderer, 'slug').props, 'autoGenerate'), false);
});

test('a slug that Craft does not generate gets no prop', () => {
    const { a } = room({ autoGenerate: false });
    a.expectStored([['slug'], ['title'], ['fields', 'none']]);
    a.applyStored([{ path: ['slug'], value: 'stored' }]);
    assert.deepEqual(a.renderer.calls.findLast(([name]) => name === 'writeValue')[2], { value: 'stored' });
});

test('the form gives the paths of its controls', () => {
    const { a } = room();
    assert.deepEqual(a.form.paths(), [['title'], ['slug'], ['postDate'], ['authorIds'], ['enabled']]);
});
