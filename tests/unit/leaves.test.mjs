// Unit test for the leaf split of field values (resources/js/leaves.js): node tests/unit/leaves.test.mjs
import assert from 'node:assert/strict';
import { flatten, sameValue, setIn, unflatten } from '../../resources/js/leaves.js';

const roundTrip = (read) => assert.deepEqual(unflatten(flatten(read)), { value: read.value ?? null });
/**
 * Each edit is a value that one user makes from `base` at the same time as the others. Each user
 * writes the leaves that changed against the shared leaves of `base`, as form-values.js does; the
 * writes then merge (the last writer of a leaf wins). Returns the merged value.
 */
const merge = (base, ...edits) => {
    const shared = flatten(base);
    const leaves = new Map(shared);
    for (const edit of edits) {
        const after = flatten(edit, shared);
        for (const [k, v] of after) if (shared.get(k) !== v) leaves.set(k, v);
        for (const k of shared.keys()) if (!after.has(k)) leaves.delete(k);
    }
    return unflatten(leaves).value;
};
/** Two edits at the same time give `expected` in both orders of the writes. */
const eitherOrder = (base, x, y, expected) => {
    assert.deepEqual(merge(base, x, y), expected);
    assert.deepEqual(merge(base, y, x), expected, 'in the other order');
};

// Round trips: every value shape.
for (const value of [null, 'text', 4, true, [], ['a', 'b'], [1, 2], { date: '2027-01-01', time: '10:00', timezone: 'UTC' }, { value: null, locale: 'en' }]) roundTrip({ value });
roundTrip({ value: [{ col1: 'a', col2: 'b', col3: true }, { col1: 'c', col2: null, col3: false }] });
// The props of a control (the chips of a relation) do not go into the leaves.
roundTrip({ value: [2], props: { elements: [{ id: 2, label: 'X' }] } });
assert.ok(![...flatten({ value: [2], props: { elements: [{ id: 2, label: 'X' }] } }).values()].some((json) => json.includes('label')));
roundTrip({ value: { type: 'url', value: 'https://x', label: 'X' } });
roundTrip({ value: { amount: '12.50', currency: 'CHF' } });
roundTrip({ value: [{ name: 'a', tags: [{ t: 1 }, { t: 2 }] }] });

// Part edits at the same time merge.

// Two users change different parts of a date field.
assert.deepEqual(
    merge({ value: { date: '', time: '', timezone: 'UTC' } }, { value: { date: '2027-03-14', time: '', timezone: 'UTC' } }, { value: { date: '', time: '09:30', timezone: 'UTC' } }),
    { date: '2027-03-14', time: '09:30', timezone: 'UTC' },
);

// Two users edit different cells of one table.
const table = [{ name: 'a', value: '1' }, { name: 'b', value: '2' }];
assert.deepEqual(
    merge({ value: table }, { value: [{ name: 'A', value: '1' }, table[1]] }, { value: [table[0], { name: 'b', value: '22' }] }),
    [{ name: 'A', value: '1' }, { name: 'b', value: '22' }],
);

// One user adds a row while the other edits a cell.
assert.deepEqual(
    merge({ value: table }, { value: [...table, { name: 'c', value: '3' }] }, { value: [{ name: 'a', value: 'x' }, table[1]] }),
    [{ name: 'a', value: 'x' }, table[1], { name: 'c', value: '3' }],
);

// A removed row goes away; a row between others goes to its place.
assert.deepEqual(merge({ value: table }, { value: [table[0]] }), [table[0]]);
assert.deepEqual(merge({ value: table }, { value: [table[0], { name: 'm', value: 'm' }, table[1]] }), [table[0], { name: 'm', value: 'm' }, table[1]]);

// A moved row keeps its ID: another user's edit in that row at the same time stays, in both orders.
{
    const rows = [{ name: 'a', value: '1' }, { name: 'b', value: '2' }, { name: 'c', value: '3' }];
    const edited = { name: 'a', value: 'x' };
    // The first row goes to the end, and the last row to the start.
    eitherOrder({ value: rows }, { value: [rows[1], rows[2], rows[0]] }, { value: [edited, rows[1], rows[2]] }, [rows[1], rows[2], edited]);
    eitherOrder({ value: rows }, { value: [rows[2], rows[0], rows[1]] }, { value: [rows[0], rows[1], { name: 'c', value: 'x' }] }, [{ name: 'c', value: 'x' }, rows[0], rows[1]]);
    // Two rows change places.
    eitherOrder({ value: rows }, { value: [rows[2], rows[1], rows[0]] }, { value: [edited, rows[1], rows[2]] }, [rows[2], rows[1], edited]);
    // A move changes only the order key of the moved row: the leaves of the other rows stay as they are.
    const before = flatten({ value: rows });
    const after = flatten({ value: [rows[2], rows[0], rows[1]] }, before);
    assert.deepEqual([...after].filter(([k, v]) => before.get(k) !== v).map(([k]) => JSON.parse(k)[0]), ['#row'], 'one leaf changes');
    assert.deepEqual([...before.keys()].filter((k) => !after.has(k)), [], 'no leaf goes');
    // A row that one user moves and another user removes: the remove wins, and no empty row stays.
    eitherOrder({ value: rows }, { value: [rows[1], rows[2], rows[0]] }, { value: [rows[1], rows[2]] }, [rows[1], rows[2]]);
    // A move with a removed row and a new row at the same time.
    assert.deepEqual(merge({ value: rows }, { value: [rows[2], { name: 'n', value: 'n' }, rows[0]] }), [rows[2], { name: 'n', value: 'n' }, rows[0]]);
}

// An empty table and a table with rows.
assert.deepEqual(merge({ value: [] }, { value: [{ name: 'n', value: 'v' }] }), [{ name: 'n', value: 'v' }]);
assert.deepEqual(merge({ value: [{ name: 'n', value: 'v' }] }, { value: [] }), []);

// A null value that becomes an object (a link field that gets a value).
assert.deepEqual(merge({ value: null }, { value: { type: 'url', value: 'https://craftcms.com' } }), { type: 'url', value: 'https://craftcms.com' });

// A whole-value clear or replace wins over a part edit (rule 1).

// A clears the date while B changes the time: the value is cleared, not { time }.
const date = { date: '2027-03-14', time: '10:00', timezone: 'UTC' };
eitherOrder({ value: date }, { value: null }, { value: { ...date, time: '11:00' } }, null);

// A clears the table while B edits a cell: no rows.
eitherOrder({ value: table }, { value: [] }, { value: [{ name: 'a', value: 'x' }, table[1]] }, []);

// Rows have stable IDs (rule 2).

// A and B each add a row at the end: both rows stay, in the same order for every order of the writes.
{
    const shared = flatten({ value: table });
    const a = flatten({ value: [...table, { name: 'A', value: 'a' }] }, shared);
    const b = flatten({ value: [...table, { name: 'B', value: 'b' }] }, shared);
    const both = (x, y) => unflatten(new Map([...shared, ...x, ...y])).value;
    const ab = both(a, b);
    assert.equal(ab.length, 4, `both added rows stay: ${JSON.stringify(ab)}`);
    assert.deepEqual(ab.slice(0, 2), table);
    assert.deepEqual(new Set(ab.slice(2).map((row) => row.name)), new Set(['A', 'B']));
    assert.deepEqual(both(b, a), ab, 'the order of the rows is the same on every client');
}

// Many rows added at one place keep their order (order keys, not numbers that run out).
{
    let value = [{ n: 0 }, { n: 999 }];
    let leaves = flatten({ value });
    for (let i = 1; i < 80; i++) {
        value = [...value.slice(0, i), { n: i }, ...value.slice(i)];
        leaves = flatten({ value }, leaves);
    }
    assert.deepEqual(unflatten(leaves).value, value);
}

// A deletes row 0 while B edits row 1: B's edit stays on its row.
assert.deepEqual(merge({ value: table }, { value: [table[1]] }, { value: [table[0], { name: 'b', value: 'edited' }] }), [{ name: 'b', value: 'edited' }]);

// A deletes a row while B edits a cell of that row: the delete wins.
eitherOrder({ value: table }, { value: [table[1]] }, { value: [{ name: 'a', value: 'edited' }, table[1]] }, [table[1]]);

// A changed row keeps its ID: an edit of a row is not a delete and an add.
{
    const before = flatten({ value: table });
    const after = flatten({ value: [{ name: 'a', value: 'changed' }, table[1]] }, before);
    const rows = (leaves) => [...leaves.keys()].filter((k) => k.startsWith('["#row"')).sort();
    assert.deepEqual(rows(after), rows(before));
}

// A fill of an empty value is no replace: two fills at the same time both stay.
{
    const added = merge({ value: [] }, { value: [{ name: 'A', value: 'a' }] }, { value: [{ name: 'B', value: 'b' }] });
    assert.deepEqual(new Set(added.map((row) => row.name)), new Set(['A', 'B']), `both first rows stay: ${JSON.stringify(added)}`);
    eitherOrder({ value: null }, { value: { date: '2027-03-14' } }, { value: { time: '09:30' } }, { date: '2027-03-14', time: '09:30' });
}

// Two members delete the two rows at the same time: an empty table, not null.
eitherOrder({ value: table }, { value: [table[1]] }, { value: [table[0]] }, []);

// Columns in any key order (handles, col10 before col2): equal rows keep their IDs.
{
    const qa = [{ question: 'q0', answer: 'a0' }, { question: 'q1', answer: 'a1' }, { question: 'q2', answer: 'a2' }];
    eitherOrder({ value: qa }, { value: qa.slice(1) }, { value: [qa[0], qa[1], { question: 'q2', answer: 'edited' }] }, [qa[1], { question: 'q2', answer: 'edited' }]);
}

// A row between two rows with the same order key (added at the same time) stays where the user put it.
{
    const shared = flatten({ value: table });
    const a = flatten({ value: [...table, { name: 'A', value: 'a' }] }, shared);
    const b = flatten({ value: [...table, { name: 'B', value: 'b' }] }, shared);
    const merged = new Map([...shared, ...a, ...b]);
    const both = unflatten(merged).value;
    const local = [...both.slice(0, 3), { name: 'X', value: 'x' }, both[3]];
    assert.deepEqual(unflatten(flatten({ value: local }, merged)).value, local);
}

// unflatten() gives a copy: a change of the value in place does not change the leaves.
{
    const leaves = flatten({ value: table });
    unflatten(leaves).value[0].name = 'changed';
    assert.deepEqual(unflatten(leaves).value, table);
}

// The generation and the row IDs stay when the value keeps its shape, so a write has only the changed leaf.
{
    const before = flatten({ value: date });
    const after = flatten({ value: { ...date, time: '11:00' } }, before);
    assert.deepEqual([...after].filter(([k, v]) => before.get(k) !== v).length, 1);
}

// sameValue compares values: generations and row IDs can differ.
assert.ok(sameValue(flatten({ value: table }), flatten({ value: table })));
assert.ok(!sameValue(flatten({ value: table }), flatten({ value: [table[0]] })));
assert.ok(!sameValue(flatten({ value: null }), new Map()), 'a value is not the same as no leaves');

// Leaves of an earlier format (no generation) do not count.
assert.deepEqual(unflatten(new Map([['["date"]', '"2027-01-01"']])), { value: null });

// The order of leaves does not change the result.
const leaves = flatten({ value: { b: 1, a: 2 } });
assert.deepEqual(unflatten(new Map([...leaves].reverse())), unflatten(leaves));

// setIn: a path from the room must not reach a prototype.
{
    const out = {};
    setIn(out, ['fields', 'body'], 'text');
    for (const path of [['__proto__', 'polluted'], [['__proto__'], 'polluted'], ['constructor', 'prototype', 'polluted'], ['fields', '__proto__', 'polluted'], ['fields', '__proto__']]) setIn(out, path, 'yes');
    assert.deepEqual(out, { fields: { body: 'text' } });
    assert.equal({}.polluted, undefined);
    assert.equal(Object.getPrototypeOf(out.fields), Object.prototype);
}

console.log('leaves: all checks passed');
