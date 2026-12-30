// The leaf split of field values: a value control syncs each part of its value on its own, so two
// users can change different parts of one value (the date and the time of a date field, the cells of
// a table) at the same time.

import { uuidv4 } from 'lib0/random';
import { keyBetween } from './blocks.js';

export const getAt = (tree, path) => path.reduce((node, segment) => (node == null ? undefined : node[segment]), tree);

// A path with one of these parts reaches the prototype of an object.
const PROTOTYPE_PARTS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Sets a value deep in an object, and makes the objects on the way. A path can come from the keys of
 * the room, which any member writes: a path that reaches a prototype sets nothing.
 */
export function setIn(root, path, value) {
    // String(): a part that is a list (["__proto__"]) becomes this key too.
    if (path.some((part) => PROTOTYPE_PARTS.has(String(part)))) return;
    let node = root;
    for (const part of path.slice(0, -1)) node = node[part] && typeof node[part] === 'object' ? node[part] : (node[part] = {});
    node[path.at(-1)] = value;
}

// The leaf map of a value: leaf path (JSON) → leaf value (JSON).
//   ["#gen"]                        the generation of the value. A clear or a replace that
//                                   changes the kind of the whole value (empty, an object, a list of
//                                   rows) writes a new one, and the leaves of an older generation do
//                                   not count. So such a change wins over a part edit at the same
//                                   time, and the value stays well-formed at its top.
//   [gen, ...path]                  a leaf. A path segment is an object key (a string) or a row ([id]).
//   ["#row", gen, ...path, [id]]    a row of the list at `path` (table rows): its order key (blocks.js,
//                                   keyBetween). Rows have stable IDs: two rows added at the same time
//                                   both stay, and an edit stays on its row when another row goes. The
//                                   leaves of a removed row do not count, and a row with no leaf does
//                                   not count: a row delete wins over a cell edit and over a move.
//   ["#list", gen, ...path]         the list at `path` is a list of rows, also when it has no row now.
// The props of a control (the chips of a relation) are not in the map: the server makes them for each
// user, and Craft draws some of them as HTML. A page must not take them from another member.
const GEN = JSON.stringify(['#gen']);
const ROW = '#row';
const LIST = '#list';

const isRows = (value) => Array.isArray(value) && value.some((item) => item !== null && typeof item === 'object');
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0;
const kindOf = (value) => (isRows(value) ? 'rows' : isObject(value) ? 'object' : 'scalar');
const isEmpty = (value) => value === null || (typeof value === 'object' && Object.keys(value).length === 0);
/** JSON with the object keys in order, so that a row compares equal in any key order. */
const canonical = (value) => JSON.stringify(value, (key, item) => (item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1))) : item));
const byKey = (a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.id < b.id ? -1 : 1);

// Do not change a leaf map after parse() read it (form-values.js keeps them in `last`): parse it once.
const parsed = new WeakMap();

/**
 * Reads a leaf map: its generation, the rows of each list ([{ id, key }] in order) and the
 * value. Leaves of another generation, and leaves of a removed row, are left out.
 */
function parse(leaves) {
    if (parsed.has(leaves)) return parsed.get(leaves);
    const gen = leaves.has(GEN) ? JSON.parse(leaves.get(GEN)) : null;
    const rows = new Map(); // list path (JSON) → Map(row ID → order key)
    const cells = [];
    for (const [pathJson, json] of leaves) {
        if (pathJson === GEN) continue;
        const path = JSON.parse(pathJson);
        if (path[0] === ROW && path[1] === gen) {
            const list = JSON.stringify(path.slice(2, -1));
            if (!rows.has(list)) rows.set(list, new Map());
            rows.get(list).set(path.at(-1)[0], JSON.parse(json));
        } else if (path[0] === LIST && path[1] === gen) {
            const list = JSON.stringify(path.slice(2));
            if (!rows.has(list)) rows.set(list, new Map());
        } else if (path[0] === gen && gen !== null) {
            cells.push([path.slice(1), JSON.parse(json)]);
        }
    }
    // A leaf counts when each row on its path is there.
    const there = (path) => path.every((segment, i) => !Array.isArray(segment) || rows.get(JSON.stringify(path.slice(0, i)))?.has(segment[0]));
    const scalars = new Map(); // path (JSON) → value
    const keys = new Map(); // object path (JSON) → its keys
    const full = new Set(); // row path (JSON) of each row that has a leaf
    for (const [path, value] of cells) {
        if (!there(path)) continue;
        scalars.set(JSON.stringify(path), value);
        for (let i = 0; i < path.length; i++) {
            if (Array.isArray(path[i])) full.add(JSON.stringify(path.slice(0, i + 1)));
            if (typeof path[i] !== 'string') continue;
            const parent = JSON.stringify(path.slice(0, i));
            if (!keys.has(parent)) keys.set(parent, new Set());
            keys.get(parent).add(path[i]);
        }
    }
    // A row counts when it has a leaf: a move writes only the order key, so a row that one member moves
    // and another member removes has a key and no leaf. The remove wins.
    const lists = new Map(
        [...rows].map(([list, keys]) => [
            list,
            [...keys]
                .filter(([id]) => full.has(JSON.stringify([...JSON.parse(list), [id]])))
                .map(([id, key]) => ({ id, key }))
                .sort(byKey),
        ]),
    );
    // A deeper leaf wins over a leaf on its path (a transient state).
    const build = (path) => {
        const at = JSON.stringify(path);
        if (lists.has(at)) return lists.get(at).map(({ id }) => build([...path, [id]]));
        if (keys.has(at)) return Object.fromEntries([...keys.get(at)].sort().map((name) => [name, build([...path, name])]));
        return scalars.has(at) ? scalars.get(at) : null;
    };
    const result = { gen, lists, value: build([]) };
    parsed.set(leaves, result);
    return result;
}

/**
 * The rows of a list with IDs and order keys, from the rows before (`old`: [{ id, key, value }] in
 * order). Equal rows keep their ID: the rows at the start and at the end, and in the middle the longest
 * common sequence. A row that is equal to a row that left another place is that row, moved: it keeps
 * its ID and gets a new order key, so an edit of another member in that row stays (a move changes only
 * the order key, as in blocks.js). A changed row keeps the ID of the row at its place; other rows are new.
 * Returns [{ id, key, value }], `value`: the row before (undefined for a new row).
 */
function rowIds(rows, old) {
    const json = rows.map(canonical);
    const same = (i, j) => old[i].json === json[j];
    const out = new Array(rows.length).fill(null);
    let start = 0;
    while (start < old.length && start < rows.length && same(start, start)) out[start] = old[start++];
    let end = 0;
    while (end < old.length - start && end < rows.length - start && same(old.length - 1 - end, rows.length - 1 - end)) {
        out[rows.length - 1 - end] = old[old.length - 1 - end];
        end++;
    }
    const n = old.length - end;
    const m = rows.length - end;
    if (start < n || start < m) {
        const lcs = Array.from({ length: n - start + 1 }, () => new Array(m - start + 1).fill(0));
        for (let i = n - 1; i >= start; i--) {
            for (let j = m - 1; j >= start; j--) lcs[i - start][j - start] = same(i, j) ? lcs[i - start + 1][j - start + 1] + 1 : Math.max(lcs[i - start + 1][j - start], lcs[i - start][j - start + 1]);
        }
        // The rows between two rows of the common sequence: those that left, and those that came.
        const gaps = [];
        let gapOld = [];
        let gapNew = [];
        const closeGap = () => {
            if (gapOld.length || gapNew.length) gaps.push({ gone: gapOld, came: gapNew });
            gapOld = [];
            gapNew = [];
        };
        for (let i = start, j = start; i < n || j < m; ) {
            if (i < n && j < m && same(i, j)) {
                closeGap();
                out[j++] = old[i++];
            } else if (j < m && (i >= n || lcs[i - start][j - start + 1] >= lcs[i - start + 1][j - start])) {
                gapNew.push(j++);
            } else {
                gapOld.push(i++);
            }
        }
        closeGap();
        // First the moved rows, in all gaps. `key: null`: the row gets a new key below.
        const gone = new Set(gaps.flatMap((gap) => gap.gone));
        for (const gap of gaps) {
            gap.came = gap.came.filter((j) => {
                const from = [...gone].find((i) => same(i, j));
                if (from === undefined) return true;
                gone.delete(from);
                out[j] = { ...old[from], key: null };
                return false;
            });
        }
        for (const gap of gaps) {
            const left = gap.gone.filter((i) => gone.has(i));
            gap.came.forEach((j, index) => (out[j] = index < left.length ? old[left[index]] : null));
        }
    }
    // New rows get keys between their neighbors. Two rows that were added at the same time can have the
    // same key: a row after its tie gets a new key too, so that a row between them has a place.
    for (let k = 0, low = null; k < rows.length; k++) {
        if (!out[k] || out[k].key === null || (low !== null && out[k].key <= low)) {
            let high = null;
            for (let x = k + 1; x < rows.length && high === null; x++) if (out[x] && out[x].key !== null && (low === null || out[x].key > low)) high = out[x].key;
            const key = keyBetween(low, high);
            out[k] = out[k] ? { ...out[k], key } : { id: uuidv4(), key };
        }
        low = out[k].key;
    }
    return out;
}

/**
 * Splits a control value into leaves (see the leaf map above). `previous`: the leaves that Yjs or this
 * page had before. Their generation and row IDs stay when the value keeps its kind. Objects and lists
 * of objects (table rows) split further; a list of scalars (selected options, element IDs) is one leaf.
 */
export function flatten(read, previous = null) {
    const out = new Map();
    const value = read?.value ?? null;
    const before = previous?.has(GEN) ? parse(previous) : null;
    // A clear, and a replace that changes the kind, make a new generation. A fill of an empty value
    // does not: two members who fill parts of an empty value at the same time both keep their part.
    const kept = before && (kindOf(before.value) === kindOf(value) || isEmpty(before.value)) && !(isEmpty(value) && !isEmpty(before.value)) ? before : null;
    const gen = kept?.gen ?? uuidv4();
    out.set(GEN, JSON.stringify(gen));
    const walk = (node, path, nodeBefore) => {
        if (isRows(node)) {
            out.set(JSON.stringify([LIST, gen, ...path]), 'true');
            const old = (kept?.lists.get(JSON.stringify(path)) ?? []).map(({ id, key }, index) => ({ id, key, value: nodeBefore?.[index], json: canonical(nodeBefore?.[index]) }));
            rowIds(node, old).forEach(({ id, key, value: rowBefore }, index) => {
                out.set(JSON.stringify([ROW, gen, ...path, [id]]), JSON.stringify(key));
                walk(node[index], [...path, [id]], rowBefore);
            });
        } else if (isObject(node)) {
            for (const [name, item] of Object.entries(node)) walk(item, [...path, name], nodeBefore?.[name]);
        } else {
            out.set(JSON.stringify([gen, ...path]), JSON.stringify(node ?? null));
        }
    };
    walk(value, [], kept?.value);
    return out;
}

/** Builds a control value from its leaves again. The result is the same on every client. */
export function unflatten(leaves) {
    // A copy: the renderer can change the value in place, and parse() keeps its result.
    return { value: structuredClone(parse(leaves).value) };
}

/** True if two leaf maps give the same value. Their generations and row IDs can differ. */
export function sameValue(a, b) {
    if (a.has(GEN) !== b.has(GEN)) return false;
    if (a.size === b.size && [...a].every(([k, v]) => b.get(k) === v)) return true;
    return JSON.stringify(parse(a).value) === JSON.stringify(parse(b).value);
}
