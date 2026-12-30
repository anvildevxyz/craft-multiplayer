// Protected fields: the fields that the field layout's conditions make read-only (`readonly`) or hide
// (`hidden`) for a member. The server sets them in the member's presence data (`protected`: path →
// kind, src/Rooms/FieldPolicy.php), so a member cannot fake them.
//
// A field key is the form path of a field, its parts joined with dots, and in a slideout the scope
// before a bar: `title`, `fields.summary`, `element:12|fields.body`. The server's paths can have
// wildcards: `*` is one part (a Matrix entry, a slideout's element ID), `**` any number of parts (an
// entry type that nests itself). A path also covers the keys below it: `fields.blocks` protects
// `fields.blocks.entries.a1.fields.body`.

import { PAGE_SCOPE } from './renderers.js';

/** The separator in the names and keys of the room's document (fields.js, guard.js). */
export const SEP = '\u001f';

/** The key of a field: its path in a scope. The page scope has no prefix. */
export function fieldKey(scopeId, path) {
    const dotted = Array.isArray(path) ? path.join('.') : String(path);
    return scopeId && scopeId !== PAGE_SCOPE.id ? `${scopeId}|${dotted}` : dotted;
}

/** Splits a field key into its scope ('' on the page) and its dotted path: the reverse of fieldKey(). */
export function splitKey(key) {
    const bar = key.indexOf('|');
    return bar < 0 ? { scope: '', path: key } : { scope: key.slice(0, bar), path: key.slice(bar + 1) };
}

/** Splits a key or a pattern into its scope ('' on the page) and its path parts. */
function split(text) {
    const { scope, path } = splitKey(text);
    return { scope, parts: path === '' ? [] : path.split('.') };
}

const partMatches = (pattern, part) => pattern === '*' || pattern === part;

/** True when the pattern's parts match the first parts of `parts` (the key is at or below it). */
function coversParts(pattern, parts, p = 0, k = 0) {
    if (p === pattern.length) return true;
    if (pattern[p] === '**') {
        for (let skip = k; skip <= parts.length; skip++) if (coversParts(pattern, parts, p + 1, skip)) return true;
        return false;
    }
    return k < parts.length && partMatches(pattern[p], parts[k]) && coversParts(pattern, parts, p + 1, k + 1);
}

/** True when a pattern of the server covers a field key. */
export function covers(pattern, key) {
    const want = split(pattern);
    const have = split(key);
    if (want.scope.endsWith(':*') ? !have.scope.startsWith(want.scope.slice(0, -1)) : want.scope !== have.scope) return false;
    return coversParts(want.parts, have.parts);
}

/**
 * The protection of a field key for a member: 'hidden', 'readonly' or null. `policy` is the member's
 * `protected` data (path → kind; an empty list when nothing is protected). Hidden wins over read-only.
 */
export function protectionOf(policy, key) {
    let found = null;
    for (const [pattern, kind] of Object.entries(policy ?? {})) {
        if (!covers(pattern, key)) continue;
        if (kind === 'hidden') return 'hidden';
        found = 'readonly';
    }
    return found;
}
