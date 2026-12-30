// A small fake of the browser and of Craft's UiRenderer, to run the form binding (resources/js/fields.js)
// in node. It has only what bindForm uses: document listeners, the #app Vue tree, and the renderer API
// (readValue, writeValue, setValue, setValues, currentValues, payload.nodes).

import * as Y from 'yjs';
import './css-escape.mjs';

const getAt = (tree, path) => path.reduce((node, segment) => (node == null ? undefined : node[segment]), tree);

/** Installs a fake document and window. Each client has its own #app tree: call useApp() before scan. */
export function installDom() {
    let app = null;
    const element = () => ({ nodeType: 1, closest: () => null, contains: () => false, append() {}, remove() {}, style: {}, dataset: {}, setAttribute() {}, replaceChildren() {} });
    globalThis.window = new EventTarget();
    globalThis.document = {
        addEventListener() {},
        removeEventListener() {},
        getElementById: (id) => (id === 'app' ? app : null),
        querySelector: () => null,
        querySelectorAll: () => [],
        activeElement: null,
        body: element(),
        createElement: element,
    };
    globalThis.requestAnimationFrame = () => 0;
    return {
        /** Makes the renderers of a client the ones that the binding finds. */
        useApp(renderers) {
            const root = { subTree: { children: renderers.map((renderer) => ({ component: renderer })) } };
            app = { _vnode: { component: root } };
        },
    };
}

/**
 * A fake UiRenderer with a value tree and the controls in `nodes` ({ path, component, writable, props,
 * valueProps }). `calls` records each write. As Craft's renderer, a read gives the props that the control
 * names in `valueProps`, and a write merges every prop that it gets into the control.
 */
export function fakeRenderer(tree, nodes) {
    const calls = [];
    const setAt = (path, value) => {
        let node = tree;
        for (const part of path.slice(0, -1)) node = node[part] ??= {};
        node[path.at(-1)] = value;
    };
    const controlAt = (path) => nodes.find((control) => JSON.stringify(control.path) === JSON.stringify(path));
    const renderer = {
        type: { __name: 'UiRenderer' },
        subTree: { el: { nodeType: 1, closest: () => null } },
        props: { payload: { nodes: nodes.map((control) => ({ control })) } },
        tree,
        calls,
        exposed: {
            readValue(path) {
                const value = getAt(tree, path);
                if (value === undefined) return null;
                const control = controlAt(path);
                const names = control?.valueProps ?? [];
                if (!names.length) return { value: structuredClone(value) };
                return structuredClone({ value, props: Object.fromEntries(names.map((name) => [name, control.props?.[name]])) });
            },
            writeValue(path, next) {
                calls.push(['writeValue', path, next]);
                setAt(path, structuredClone(next.value));
                const control = controlAt(path);
                if (control && next.props) control.props = { ...control.props, ...structuredClone(next.props) };
                return true;
            },
            setValue(path, value) {
                calls.push(['setValue', path, value]);
                setAt(path, structuredClone(value));
            },
            setValues(list) {
                calls.push(['setValues', list]);
                for (const { path, value } of list) setAt(path, structuredClone(value));
            },
            currentValues: () => tree,
        },
    };
    return renderer;
}

/**
 * A fake session: a Y.Doc, and an awareness that only answers who leads. `protects(key)` gives the
 * protection of a field key for the session's user (cp.js); by default nothing is protected.
 * `fills(scopeId, key, atJoin)` tells if the client fills a field that the room lacks, as the leader among
 * the members who may change it (default: the awareness rule for a field that is not protected).
 * `policyOfClient(client)` gives the protected fields of the user of a Yjs client (transport.js).
 */
export function fakeSession({ leader = false, seed = false, protects = () => null, fills = null, policyOfClient = () => null } = {}) {
    const session = {
        doc: new Y.Doc(),
        transport: { policyOfClient },
        seed,
        protects,
        hidesAny: () => true,
        // Soft locks and claims are off (locks.js).
        softLocks: () => null,
        claims: () => null,
        endedClaims: { endOf: () => null },
        moderates: () => false,
        // As cp.js: not for a protected field, else the rule of the awareness (mayFill).
        fills: fills ?? ((scopeId, key, atJoin) => !protects(key) && session.awareness.mayFill(scopeId, { atJoin })),
        context: { kind: 'entry', room: 'multiplayer.entry.1.1', craft: {} },
        awareness: {
            isLeader: () => leader,
            // The rule of awareness.mayFill: at the join on the page the seed, else the leader.
            mayFill: (scope, { atJoin = false } = {}) => (atJoin && (scope === null || scope === 'page') ? seed : leader),
            addRenderer() {},
            removeRenderer() {},
            setLocal() {},
            clearLocal() {},
            setLocks() {},
            render() {},
            remote: () => new Map(),
        },
    };
    return session;
}

/**
 * Sends every update of one doc to the others, as the transport does. pause() holds the updates back,
 * so that two clients can change the same thing at the same time; flush() sends them.
 */
export function linkDocs(...docs) {
    const REMOTE = 'remote';
    let held = null;
    const send = (doc, update) => {
        for (const other of docs) if (other !== doc) Y.applyUpdate(other, update, REMOTE);
    };
    for (const doc of docs) {
        doc.on('update', (update, origin) => {
            if (origin === REMOTE) return;
            if (held) held.push([doc, update]);
            else send(doc, update);
        });
    }
    // Start from the same state.
    for (const a of docs) for (const b of docs) if (a !== b) Y.applyUpdate(b, Y.encodeStateAsUpdate(a), REMOTE);
    return {
        pause: () => (held ??= []),
        flush() {
            const list = held ?? [];
            held = null;
            for (const [doc, update] of list) send(doc, update);
        },
    };
}
