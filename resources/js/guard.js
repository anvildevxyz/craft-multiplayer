// UpdateGuard: the browser checks a remote Yjs update before it applies it. It decodes the update
// without applying it, finds the fields that the update changes, and rejects the whole update when one
// of them is protected (policy.js) for the member who made the change. Yjs cannot apply part of an
// update.
//
// The fields of the room's document (fields.js, cp.js):
//   form-values, form-text, form-structure,        one key for each field: its JSON path (`form-values`:
//   form-blocks                                    the path, SEP and a leaf); in a slideout with the
//                                                  scope as a suffix (`form-values@element:12`)
//   own{suffix}SEP{path}                           the shared type of a field type of another plugin
//   any other root                                 a CKEditor field: its name is the field key
//
// A change is an insert (a new item in a field) or a delete (of an item in a field). In an update that
// a member sends (`upd`), all changes are that member's. An answer to a join or a repair (`sync`) also
// holds the changes of other members, also of members who left long ago: the guard judges each insert
// by the user of the client that made it, when it knows that client (from its messages in this
// session), and accepts the others. It cannot judge the deletes of a sync: a delete names the deleted
// item, not the member who deleted it.

import * as Y from 'yjs';
import { fieldKey, protectionOf, SEP } from './policy.js';

const FORM_ROOT = /^(?:form-values|form-text|form-structure|form-blocks)(?:@(element:\d+))?$/;
const OWN_ROOT = new RegExp(`^own(?:@(element:\\d+))?${SEP}([\\s\\S]*)$`);

/** A JSON path, or null. */
function parsePath(text) {
    try {
        const path = JSON.parse(text);
        return Array.isArray(path) ? path : null;
    } catch {
        return null;
    }
}

/**
 * The field key of a root type and the key of its top-level item. Null when the key names no field:
 * no control reads it.
 */
export function fieldOfRoot(root, key) {
    const form = FORM_ROOT.exec(root);
    const own = form ? null : OWN_ROOT.exec(root);
    if (!form && !own) return root;
    const text = form ? (typeof key === 'string' ? key.split(SEP)[0] : null) : own[2];
    const path = text === null ? null : parsePath(text);
    return path ? fieldKey((form ?? own)[1] ?? null, path) : null;
}

/** The structs of an update by client, in clock order, to find the struct of an ID. */
function indexStructs(structs) {
    const byClient = new Map();
    for (const struct of structs) {
        if (struct instanceof Y.Skip) continue;
        const list = byClient.get(struct.id.client) ?? [];
        list.push(struct);
        byClient.set(struct.id.client, list);
    }
    return byClient;
}

/** The struct of an update that holds an ID (a binary search: the structs of a client are in clock order). */
function findIn(byClient, id) {
    const list = byClient.get(id.client);
    let low = 0;
    let high = (list?.length ?? 0) - 1;
    while (low <= high) {
        const mid = (low + high) >> 1;
        const struct = list[mid];
        if (id.clock < struct.id.clock) high = mid - 1;
        else if (id.clock >= struct.id.clock + struct.length) low = mid + 1;
        else return struct;
    }
    return null;
}

/**
 * The changes of an update, by field: { inserts: Map<client, Set<field>>, deletes: Set<field>,
 * unknown: Set<client> }. `unknown` lists the clients of changes whose place the guard cannot find yet
 * (their parent, or the deleted item, is in a message that did not arrive). `withDeletes: false` skips
 * the deletes. Parts that the document has already (structs it holds, items it deleted) change nothing
 * and do not count.
 */
function changesOf(doc, update, { withDeletes = true } = {}) {
    const { structs, ds } = Y.decodeUpdate(update);
    const own = indexStructs(structs);
    // The updates that wait in Yjs: decoded only when a lookup needs them.
    let pending = null;
    // Struct → its field (a field key, or null for a key that names no field), or undefined when its
    // place is not known. Filled while the guard walks up from an item to its root.
    const fields = new Map();

    /** The field of an item of the local document: from its root type and the key of its top-level item. */
    function fieldInDoc(item) {
        let top = item;
        while (top.parent?._item) top = top.parent._item;
        if (!top.parent || top.parent instanceof Y.ID) return undefined;
        return fieldOfRoot(Y.findRootTypeKey(top.parent), top.parentSub);
    }

    /** The struct (an item or a GC) of an ID: in the document, in the update, or in the updates that wait. */
    function structAt(id) {
        if (id.clock < Y.getState(doc.store, id.client)) return Y.getItem(doc.store, id);
        const found = findIn(own, id);
        if (found) return found;
        if (!doc.store.pendingStructs) return null;
        pending ??= indexStructs(Y.decodeUpdate(doc.store.pendingStructs.update).structs);
        return findIn(pending, id);
    }

    /** The field of a struct, without recursion: an origin chain can be long. */
    function fieldOf(start) {
        const chain = [];
        const visited = new Set();
        let struct = start;
        let field;
        for (;;) {
            if (fields.has(struct)) {
                field = fields.get(struct);
                break;
            }
            // A crafted update can make its references go round: its place is not known.
            if (visited.has(struct)) {
                field = undefined;
                break;
            }
            visited.add(struct);
            chain.push(struct);
            // Deleted content that the document dropped: Yjs drops an item next to it too.
            if (struct instanceof Y.GC) {
                field = null;
                break;
            }
            // An item of the document: its parent is a type.
            if (struct.parent instanceof Y.AbstractType) {
                field = fieldInDoc(struct);
                break;
            }
            if (typeof struct.parent === 'string') {
                field = fieldOfRoot(struct.parent, struct.parentSub);
                break;
            }
            // The parent item, or (when the update leaves out the parent) the neighbour it is next to.
            const next = struct.parent ?? struct.origin ?? struct.rightOrigin;
            struct = next ? structAt(next) : null;
            if (!struct) {
                field = undefined;
                break;
            }
        }
        for (const item of chain) fields.set(item, field);
        return field;
    }

    const inserts = new Map();
    const unknown = new Set();
    for (const struct of structs) {
        if (!(struct instanceof Y.Item) || struct.id.clock + struct.length <= Y.getState(doc.store, struct.id.client)) continue;
        const field = fieldOf(struct);
        if (field === undefined) unknown.add(struct.id.client);
        if (field === undefined || field === null) continue;
        const set = inserts.get(struct.id.client) ?? new Set();
        set.add(field);
        inserts.set(struct.id.client, set);
    }

    const deletes = new Set();
    if (!withDeletes) return { inserts, deletes, unknown };
    for (const [client, ranges] of ds.clients) {
        for (const { clock, len } of ranges) {
            for (let at = clock; at < clock + len; ) {
                const struct = structAt(Y.createID(client, at));
                // An item that is not here yet: Yjs keeps the delete until it comes.
                if (!struct) {
                    unknown.add(client);
                    break;
                }
                if (struct instanceof Y.Item && !(struct.deleted && struct.parent instanceof Y.AbstractType)) {
                    const field = fieldOf(struct);
                    if (field === undefined) unknown.add(client);
                    else if (field !== null) deletes.add(field);
                }
                at = struct.id.clock + struct.length;
            }
        }
    }
    return { inserts, deletes, unknown };
}

/**
 * Checks a remote update. `policyOf(userId)` gives a member's protected fields (policy.js). `sender` is
 * the user ID that the server gives for the sender. For a `sync`, `ownerOf(client)` gives the user of a
 * Yjs client (from the messages of that client), or undefined: the inserts of a known client count as
 * its user's, the others are not judged.
 *
 * Returns { ok: true }, or { ok: false, paths, users } with the protected fields that the update changes
 * and the users who changed them.
 * `unknown: true` says that the guard cannot place an insert yet, and the sender may not change every
 * field: the caller drops the update without blame, and the repair sends it again with its parent.
 */
export function checkUpdate(doc, update, { policyOf, sender, ownerOf = null }) {
    const { inserts, deletes, unknown } = changesOf(doc, update, { withDeletes: !ownerOf });
    const authorOf = (client) => (ownerOf ? ownerOf(client) : sender);
    const paths = new Set();
    const users = new Set();
    const judge = (userId, fields) => {
        if (userId === undefined) return;
        const policy = policyOf(userId);
        for (const field of fields) {
            if (!protectionOf(policy, field)) continue;
            paths.add(field);
            users.add(String(userId));
        }
    };
    for (const [client, fields] of inserts) judge(authorOf(client), fields);
    if (!ownerOf) judge(sender, deletes);
    if (paths.size) return { ok: false, paths: [...paths].sort(), users: [...users] };
    const mayChangeAll = (userId) => userId === undefined || Object.keys(policyOf(userId) ?? {}).length === 0;
    return [...unknown].every((client) => mayChangeAll(authorOf(client))) ? { ok: true } : { ok: false, paths: [], unknown: true };
}
