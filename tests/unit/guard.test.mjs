// Unit tests for the UpdateGuard: two Yjs documents. B makes a change, and A checks B's update
// with B's protected fields before it applies it.
// Run: node tests/unit/guard.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import { checkUpdate, fieldOfRoot } from '../../resources/js/guard.js';

const SEP = '\u001f';
const B = '7';
const PROTECTED = {
    'fields.summary': 'readonly',
    'fields.body': 'readonly',
    'fields.blocks.entries.*.fields.secret': 'hidden',
    'element:*|fields.note': 'readonly',
    'fields.location': 'readonly',
    'fields.cards': 'readonly',
};
const policyOf = (userId) => (String(userId) === B ? PROTECTED : []);

/** A and B with the same start state; `change(docB)` is B's change. Returns A's verdict on B's update. */
function verdict(change, { setup = () => {}, ownerOf = null } = {}) {
    const a = new Y.Doc();
    const b = new Y.Doc();
    setup(a);
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    const before = Y.encodeStateVector(b);
    change(b);
    const update = Y.encodeStateAsUpdate(b, before);
    return checkUpdate(a, update, { policyOf, sender: B, ownerOf });
}

test('the field of each root and key', () => {
    assert.equal(fieldOfRoot('form-values', `["fields","summary"]${SEP}`), 'fields.summary');
    assert.equal(fieldOfRoot('form-values', `["fields","when"]${SEP}date`), 'fields.when');
    assert.equal(fieldOfRoot('form-text', '["title"]'), 'title');
    assert.equal(fieldOfRoot('form-text@element:12', '["fields","note"]'), 'element:12|fields.note');
    assert.equal(fieldOfRoot('form-blocks', '["fields","blocks"]'), 'fields.blocks');
    assert.equal(fieldOfRoot('form-structure', '["fields","cards"]'), 'fields.cards');
    assert.equal(fieldOfRoot(`own${SEP}["fields","location"]`, null), 'fields.location');
    assert.equal(fieldOfRoot(`own@element:3${SEP}["fields","location"]`, null), 'element:3|fields.location');
    assert.equal(fieldOfRoot('fields.richBody', null), 'fields.richBody', 'a CKEditor field: the root name');
    assert.equal(fieldOfRoot('element:12|fields.body', null), 'element:12|fields.body');
    assert.equal(fieldOfRoot('form-values', 'not json'), null, 'a key that names no field');
});

test('an update that changes an allowed field is accepted', () => {
    assert.deepEqual(verdict((b) => b.getMap('form-text').set('["title"]', new Y.Text('Hello'))), { ok: true });
    assert.deepEqual(verdict((b) => b.getMap('form-values').set(`["fields","color"]${SEP}`, 'red')), { ok: true });
    assert.deepEqual(verdict((b) => b.getXmlFragment('fields.rich').insert(0, [new Y.XmlText('x')])), { ok: true });
});

test('an update that changes a protected value leaf is rejected', () => {
    assert.deepEqual(verdict((b) => b.getMap('form-values').set(`["fields","summary"]${SEP}`, 'forged')), { ok: false, paths: ['fields.summary'], users: [B] });
});

test('an edit inside an existing protected text is rejected', () => {
    const setup = (a) => a.getMap('form-text').set('["fields","summary"]', new Y.Text('Stored'));
    const result = verdict((b) => b.getMap('form-text').get('["fields","summary"]').insert(6, ' and forged'), { setup });
    assert.deepEqual(result, { ok: false, paths: ['fields.summary'], users: [B] });
});

test('a CKEditor fragment, a Matrix entry field, a slideout scope, a card list and an own type are protected', () => {
    assert.deepEqual(verdict((b) => b.getXmlFragment('fields.body').insert(0, [new Y.XmlElement('paragraph')])).paths, ['fields.body']);
    const setup = (a) => {
        const p = new Y.XmlElement('paragraph');
        a.getXmlFragment('fields.body').insert(0, [p]);
        p.insert(0, [new Y.XmlText('Stored')]);
    };
    const deep = verdict((b) => b.getXmlFragment('fields.body').get(0).get(0).insert(0, 'x'), { setup });
    assert.deepEqual(deep.paths, ['fields.body'], 'a change deep in the fragment');
    assert.deepEqual(verdict((b) => b.getMap('form-text').set('["fields","blocks","entries","u1","fields","secret"]', new Y.Text('x'))).paths, ['fields.blocks.entries.u1.fields.secret']);
    assert.deepEqual(verdict((b) => b.getMap('form-text@element:12').set('["fields","note"]', new Y.Text('x'))).paths, ['element:12|fields.note']);
    assert.deepEqual(verdict((b) => b.getMap('form-values').set(`["fields","note"]${SEP}`, 'x')), { ok: true }, 'the page field of the same name is open');
    assert.deepEqual(verdict((b) => b.getMap('form-structure').set('["fields","cards"]', '{}')).paths, ['fields.cards']);
    assert.deepEqual(verdict((b) => b.getMap(`own${SEP}["fields","location"]`).set('lat', 1)).paths, ['fields.location']);
});

test('a change of an allowed and a protected field is rejected as a whole', () => {
    const result = verdict((b) =>
        b.transact(() => {
            b.getMap('form-text').set('["title"]', new Y.Text('Hello'));
            b.getMap('form-values').set(`["fields","summary"]${SEP}`, 'forged');
        }),
    );
    assert.deepEqual(result, { ok: false, paths: ['fields.summary'], users: [B] });
});

test('a delete in a protected field is rejected', () => {
    const setup = (a) => a.getMap('form-text').set('["fields","summary"]', new Y.Text('Stored'));
    assert.deepEqual(verdict((b) => b.getMap('form-text').get('["fields","summary"]').delete(0, 3), { setup }), { ok: false, paths: ['fields.summary'], users: [B] });
    const leaf = (a) => a.getMap('form-values').set(`["fields","summary"]${SEP}`, 'Stored');
    assert.deepEqual(verdict((b) => b.getMap('form-values').delete(`["fields","summary"]${SEP}`), { setup: leaf }), { ok: false, paths: ['fields.summary'], users: [B] });
});

test('in a sync, an insert counts as the change of the member whose client made it', () => {
    // A third member (client 1, user 2) wrote the summary; B relays it in a sync answer.
    const admin = new Y.Doc();
    admin.clientID = 1;
    admin.getMap('form-values').set(`["fields","summary"]${SEP}`, 'by the admin');
    const relayed = Y.encodeStateAsUpdate(admin);
    const a = new Y.Doc();
    const ownerOf = (client) => (client === 1 ? '2' : undefined);
    assert.deepEqual(checkUpdate(a, relayed, { policyOf, sender: B, ownerOf }), { ok: true });
    assert.deepEqual(checkUpdate(a, relayed, { policyOf, sender: B, ownerOf: () => undefined }), { ok: true }, 'the change of an unknown client is not judged');
    assert.deepEqual(checkUpdate(a, relayed, { policyOf, sender: B, ownerOf: () => B }).paths, ['fields.summary'], "a known client of the sender's user");
    assert.deepEqual(checkUpdate(a, relayed, { policyOf, sender: B }).paths, ['fields.summary'], 'in an upd, everything is the sender');
});

test('an insert whose place is not known yet: dropped without blame when the sender has protected fields', () => {
    const b = new Y.Doc();
    const text = new Y.Text('Stored');
    b.getMap('form-text').set('["title"]', text);
    const first = Y.encodeStateAsUpdate(b);
    const before = Y.encodeStateVector(b);
    text.insert(6, '!');
    const second = Y.encodeStateAsUpdate(b, before);
    const a = new Y.Doc();
    assert.deepEqual(checkUpdate(a, second, { policyOf, sender: B }), { ok: false, paths: [], unknown: true });
    assert.deepEqual(checkUpdate(a, second, { policyOf, sender: '2' }), { ok: true }, 'a member without protected fields may change anything');
    Y.applyUpdate(a, first);
    assert.deepEqual(checkUpdate(a, second, { policyOf, sender: B }), { ok: true }, 'with the parent known, the place is found');
});

test('parts that the document has already change nothing and do not count', () => {
    // The admin's summary is in A's document; B (summary read-only) sends all of its state again.
    const admin = new Y.Doc();
    admin.getMap('form-text').set('["fields","summary"]', new Y.Text('by the admin'));
    admin.getMap('form-text').get('["fields","summary"]').delete(0, 3);
    const a = new Y.Doc();
    const b = new Y.Doc();
    Y.applyUpdate(a, Y.encodeStateAsUpdate(admin));
    Y.applyUpdate(b, Y.encodeStateAsUpdate(admin));
    b.getMap('form-text').set('["title"]', new Y.Text('B'));
    assert.deepEqual(checkUpdate(a, Y.encodeStateAsUpdate(b), { policyOf, sender: B }), { ok: true });
});

test('a delete range over dropped content still finds a protected item after it', () => {
    const a = new Y.Doc();
    const texts = a.getMap('form-text');
    // Content that is deleted and dropped (a GC struct), then the summary, from the same client.
    texts.set('["fields","old"]', new Y.Text('old text'));
    texts.delete('["fields","old"]');
    texts.set('["fields","summary"]', new Y.Text('Stored'));
    const b = new Y.Doc();
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    b.getMap('form-text').get('["fields","summary"]').delete(0, 6);
    // B's whole state: its delete set names one range of A's client, from the dropped content on.
    assert.deepEqual(checkUpdate(a, Y.encodeStateAsUpdate(b), { policyOf, sender: B }), { ok: false, paths: ['fields.summary'], users: [B] });
});

test('a crafted update whose references go round is not placed, and the check ends', () => {
    // Two items of client 9, each the origin of the other, without a parent (update format v1).
    const encoder = encoding.createEncoder();
    for (const n of [1, 2, 9, 0]) encoding.writeVarUint(encoder, n);
    for (const origin of [1, 0]) {
        encoding.writeUint8(encoder, 0x80 | 4);
        encoding.writeVarUint(encoder, 9);
        encoding.writeVarUint(encoder, origin);
        encoding.writeVarString(encoder, 'x');
    }
    encoding.writeVarUint(encoder, 0);
    const update = encoding.toUint8Array(encoder);
    assert.deepEqual(checkUpdate(new Y.Doc(), update, { policyOf, sender: B }), { ok: false, paths: [], unknown: true });
});
