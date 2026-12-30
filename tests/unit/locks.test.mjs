// The rules of the soft locks and claims in locks.js: who holds a lock, when it ends, which
// fields lock; and the form presence that enforces them.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import './css-escape.mjs';
import { canLock, CLAIM_GRACE, createEndedClaims, createLocalClaims, createLocalLock, holdersOf, lockedFor } from '../../resources/js/locks.js';

const KEY = '["fields","category"]';
const ann = { id: 1, name: 'Ann' };
const bob = { id: 2, name: 'Bob' };
const focus = (user, key, { scope = 'page', lock = true, since = 1 } = {}) => ({ user, s: { p: key, sc: scope }, lk: lock ? [{ k: key, sc: scope, kind: 'soft', since }] : [] });
const kinds = { [KEY]: 'value', '["title"]': 'text', '["fields","body"]': 'value' };
const kindOf = (key) => kinds[key] ?? null;

test('only value fields lock', () => {
    assert.equal(canLock('value'), true);
    for (const kind of ['text', 'blocks', 'cards', 'own', null, undefined]) assert.equal(canLock(kind), false);
    // A text field in a state (a changed client) does not lock on this page either.
    const states = new Map([[5, focus(ann, '["title"]')]]);
    assert.equal(lockedFor(9, states, 'page', kindOf).size, 0);
});

test('when two members lock the same field, the older lock holds on every screen, then the lowest client ID', () => {
    // The same start time: the lowest client ID.
    const states = [[40, focus(bob, KEY, { since: 3 })], [12, focus(ann, KEY, { since: 3 })]];
    assert.deepEqual(holdersOf(states, 'page').get(KEY), { clientId: 12, user: ann, kind: 'soft', since: 3, shownSince: 3 });
    // Bob's lock is older: a later lock of a lower client ID does not take it away.
    assert.equal(holdersOf([[40, focus(bob, KEY, { since: 2 })], [12, focus(ann, KEY, { since: 3 })]], 'page').get(KEY).clientId, 40);
    // Ann's screen and Bob's screen agree: the field is locked for Bob only.
    assert.equal(lockedFor(12, states, 'page', kindOf).size, 0);
    assert.equal(lockedFor(40, states, 'page', kindOf).get(KEY).user, ann);
});

test('a lock is in its scope only, and only on the focused field', () => {
    const states = [[12, focus(ann, KEY, { scope: 'element:7' })]];
    assert.equal(holdersOf(states, 'page').size, 0);
    assert.equal(holdersOf(states, 'element:7').size, 1);
    // A soft lock on another field than the focus (the member left the field) holds nothing.
    assert.equal(holdersOf([[12, { user: ann, s: { p: '["fields","body"]', sc: 'page' }, lk: [{ k: KEY, sc: 'page', kind: 'soft' }] }]], 'page').size, 0);
    // An unknown kind of lock holds nothing.
    assert.equal(holdersOf([[12, { ...focus(ann, KEY), lk: [{ k: KEY, sc: 'page', kind: 'other' }] }]], 'page').size, 0);
    // A focus without a lock (soft locks off on that page, or a field it may not change) holds nothing.
    assert.equal(holdersOf([[12, focus(ann, KEY, { lock: false })]], 'page').size, 0);
});

test('the lock ends when the holder leaves the room: their state is gone', () => {
    const states = new Map([[12, focus(ann, KEY)], [40, { user: bob, s: null }]]);
    assert.equal(lockedFor(40, states, 'page', kindOf).size, 1);
    states.delete(12);
    assert.equal(lockedFor(40, states, 'page', kindOf).size, 0);
});

test('the local lock ends after the idle time without input, and input keeps it', () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    try {
        let ended = 0;
        const lock = createLocalLock({ scope: 'page', onEnd: () => ended++ });
        const first = lock.hold(KEY, 1000);
        assert.deepEqual({ k: first.k, sc: first.sc, kind: first.kind }, { k: KEY, sc: 'page', kind: 'soft' });
        mock.timers.tick(800);
        lock.touch();
        mock.timers.tick(800);
        assert.equal(ended, 0, 'input in the field keeps the lock');
        // The same field again: the same lock, with the same start time.
        assert.equal(lock.hold(KEY, 1000), first);
        mock.timers.tick(1000);
        assert.equal(ended, 1);
        assert.equal(lock.current(), null);
    } finally {
        mock.timers.reset();
    }
});

test('the local lock ends on blur without onEnd, and idle time 0 keeps it until then', () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    try {
        let ended = 0;
        const lock = createLocalLock({ scope: 'page', onEnd: () => ended++ });
        lock.hold(KEY, 0);
        mock.timers.tick(10 * 60_000);
        assert.notEqual(lock.current(), null);
        lock.hold('["fields","body"]', 1000);
        assert.equal(lock.current().k, '["fields","body"]', 'another field: a new lock');
        lock.release();
        mock.timers.tick(5000);
        assert.equal(lock.current(), null);
        assert.equal(ended, 0);
    } finally {
        mock.timers.reset();
    }
});

// The form presence enforces the locks (form-presence.js).

/** A small fake DOM for formPresence: one value control box and one text control box. */
async function presence({ softLocks = { idle: 0 }, claims = null, mayWrite = () => true, session = {} } = {}) {
    const writable = { mayWrite };
    const Y = await import('yjs');
    const listeners = new Map();
    const appended = [];
    let remote = new Map();
    const element = (extra = {}) => ({
        nodeType: 1, isConnected: true, style: {}, dataset: {}, classList: { add() {} }, children: [],
        setAttribute(name, value) { this[`@${name}`] = value; },
        getAttribute(name) { return this[`@${name}`] ?? null; },
        append(...nodes) { this.children.push(...nodes); },
        replaceChildren() { this.children = []; },
        addEventListener(name, fn) { this[`on${name}`] = fn; },
        remove() {}, closest: () => null, contains: () => false, querySelector: () => null,
        getBoundingClientRect: () => ({ left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20 }),
        ...extra,
    });
    const field = element({ '@label': 'Category', querySelector: (selector) => (selector === '[data-ui-control-path]' ? boxes[KEY] : null) });
    const boxes = { [KEY]: element({ dataset: { uiControlPath: KEY }, isConnected: true, inert: false, closest: (s) => (s === 'craft-field' ? field : null) }) };
    globalThis.innerHeight = 800;
    globalThis.history = { state: null };
    globalThis.window = globalThis.window ?? {};
    globalThis.getComputedStyle = () => ({ overflowY: 'visible', zIndex: 'auto' });
    globalThis.requestAnimationFrame = () => 0;
    globalThis.document = {
        addEventListener: (name, fn) => listeners.set(name, fn),
        removeEventListener() {},
        querySelector: (selector) => (selector === '.mp-announce' ? (appended.find((node) => node.className?.includes('mp-announce')) ?? null) : null),
        getElementById: () => null,
        head: element(),
        activeElement: null,
        body: element({ append: (node) => appended.push(node) }),
        createElement: () => element(),
    };
    const scope = { id: 'page', root: () => ({ querySelectorAll: (selector) => Object.entries(boxes).filter(([key]) => selector.includes(CSS.escape(key))).map(([, box]) => box) }), contains: () => true };
    let render = null;
    let localState = null;
    let localLocks = [];
    const doc = new Y.Doc();
    const { formPresence } = await import('../../resources/js/form-presence.js');
    const controls = new Map([[KEY, { kind: 'value', path: ['fields', 'category'] }], ['["title"]', { kind: 'text', path: ['title'] }]]);
    const ctx = {
        doc, scope, controls, texts: doc.getMap('form-text'), state: { destroyed: false },
        session: { softLocks: () => softLocks, claims: () => claims, context: { userId: 9 }, endedClaims: createEndedClaims(), moderates: () => false, notify() {}, ...session },
        mayWrite: (key) => writable.mayWrite(key),
        controlKeyOf: (target) => target?.key ?? null,
        textKeyOf: () => null,
        awareness: { addRenderer: (fn) => (render = fn), removeRenderer() {}, setLocal: (s) => (localState = s), clearLocal: () => (localState = null), setLocks: (scope, list) => (localLocks = list), render() {}, remote: () => remote },
    };
    const form = formPresence(ctx);
    const status = () => appended.findLast((node) => node['@role'] === 'status')?.textContent ?? null;
    return { form, field, writable, controls, setRemote: (next) => (remote = next), box: boxes[KEY], render: (remote) => render(remote), focusIn: (key) => listeners.get('focusin')({ target: { key } }), local: () => localState, locks: () => localLocks, status, me: doc.clientID };
}

test('a field that another member holds is read-only, has a live region text, and is free again when the lock ends', async () => {
    const page = await presence();
    page.render(new Map([[page.me + 1, focus(ann, KEY)]]));
    assert.equal(page.box.inert, true);
    assert.equal(page.status(), 'Ann is editing Category. The field is read-only for you.');
    page.render(new Map([[page.me + 1, { user: ann, s: null }]]));
    assert.equal(page.box.inert, false);
    assert.equal(page.status(), 'Category is free again.');
    page.form.destroy();
});

test('a focused value field takes the lock; a text field and a protected field do not', async () => {
    const page = await presence({ mayWrite: (key) => key !== '["fields","body"]' });
    page.focusIn(KEY);
    assert.equal(page.locks()[0]?.k, KEY);
    page.focusIn('["title"]');
    assert.deepEqual(page.locks(), [], 'text fields never lock');
    page.form.destroy();
});

test('with soft locks off, nothing locks', async () => {
    const page = await presence({ softLocks: null });
    page.focusIn(KEY);
    assert.deepEqual(page.locks(), []);
    page.render(new Map([[page.me + 1, focus(ann, KEY)]]));
    assert.equal(page.box.inert, false);
    page.form.destroy();
});

test('a member who loses the tie-break drops the claim', async () => {
    const page = await presence();
    page.focusIn(KEY);
    assert.equal(page.locks()[0]?.k, KEY);
    page.render(new Map([[page.me - 1, focus(ann, KEY)]]));
    assert.deepEqual(page.locks(), []);
    assert.equal(page.box.inert, true);
    page.form.destroy();
});

test('a box keeps its read-only state while any reason holds it (renderers.js setReadOnly)', async () => {
    const { setReadOnly } = await import('../../resources/js/renderers.js');
    const box = { inert: false };
    setReadOnly(box, 'protected', true);
    setReadOnly(box, 'lock', true);
    setReadOnly(box, 'lock', false);
    assert.equal(box.inert, true, 'the end of a lock does not open a protected field');
    setReadOnly(box, 'protected', false);
    assert.equal(box.inert, false);
    const before = { inert: true };
    setReadOnly(before, 'lock', true);
    setReadOnly(before, 'lock', false);
    assert.equal(before.inert, true, 'a box that was inert before stays inert');
});

test("a page does not take a lock that another member holds, also before its render shows it", async () => {
    const page = await presence();
    page.setRemote(new Map([[page.me + 1, focus(ann, KEY, { since: Date.now() })]]));
    page.focusIn(KEY);
    assert.deepEqual(page.locks(), []);
    page.form.destroy();
});

const claim = (user, key, { since = Date.now() - 1000, until = since + 60_000, scope = 'page', soft = false } = {}) => ({
    user,
    s: soft ? { p: key, sc: scope } : null,
    lk: [...(soft ? [{ k: key, sc: scope, kind: 'soft', since }] : []), { k: key, sc: scope, kind: 'claim', since, until }],
});

test('a claim holds without the focus, until its maximum time (with a grace for late timers)', () => {
    const now = 1_000_000;
    const states = [[12, claim(ann, KEY, { since: now - 1000, until: now + 1000 })]];
    assert.equal(holdersOf(states, 'page', { now }).get(KEY).kind, 'claim');
    assert.equal(holdersOf(states, 'page', { now: now + 1000 + CLAIM_GRACE - 1 }).size, 1);
    assert.equal(holdersOf(states, 'page', { now: now + 1000 + CLAIM_GRACE }).size, 0, 'a claim after its end time holds nothing');
    // With claims off on this page, a claim holds nothing.
    assert.equal(holdersOf(states, 'page', { now, kinds: ['soft'] }).size, 0);
});

test('a claim wins over a soft lock, also over the soft lock of the same holder', () => {
    const both = [[12, claim(ann, KEY, { soft: true })]];
    assert.equal(holdersOf(both, 'page').get(KEY).kind, 'claim');
    // An older soft lock of another member does not win over a claim.
    const states = [[5, focus(bob, KEY, { since: 0 })], [12, claim(ann, KEY, { since: Date.now() - 5 })]];
    assert.deepEqual([holdersOf(states, 'page').get(KEY).clientId, holdersOf(states, 'page').get(KEY).kind], [12, 'claim']);
});

test('a claim ends when the holder leaves the room: their state is gone', () => {
    const states = new Map([[12, claim(ann, KEY)]]);
    assert.equal(lockedFor(40, states, 'page', kindOf).size, 1);
    states.delete(12);
    assert.equal(lockedFor(40, states, 'page', kindOf).size, 0);
});

test('the local claim ends at its maximum time, and a release ends it at once', () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    try {
        const ended = [];
        const claims = createLocalClaims({ scope: 'page', onEnd: (key) => ended.push(key) });
        claims.claim(KEY, 5000);
        claims.claim('["fields","body"]', 1000);
        assert.deepEqual(claims.list().map((lock) => [lock.k, lock.kind, lock.until - lock.since]), [[KEY, 'claim', 5000], ['["fields","body"]', 'claim', 1000]]);
        claims.release('["fields","body"]');
        mock.timers.tick(4999);
        assert.equal(claims.has(KEY), true);
        mock.timers.tick(1);
        assert.deepEqual(ended, [KEY], 'only the claim that was not released ends with onEnd');
        assert.deepEqual(claims.list(), []);
    } finally {
        mock.timers.reset();
    }
});

test('the claim control keeps the field, shows the claim of another member, and releases with one click', async () => {
    const page = await presence({ softLocks: null, claims: { max: 60_000 } });
    page.render(new Map());
    const button = page.field.children.find((node) => node.slot === 'actions');
    assert.ok(button, 'the field has a claim control in its actions slot');
    assert.equal(button['@aria-label'], 'Keep Category for me');
    button.onclick();
    assert.deepEqual(page.locks().map((lock) => lock.kind), ['claim']);
    page.render(new Map());
    assert.equal(button['@aria-label'], 'Release Category');
    button.onclick();
    assert.deepEqual(page.locks(), [], 'one click releases the claim');
    page.render(new Map());

    // Another member keeps the field: read-only, with the name and the start time.
    page.render(new Map([[page.me + 1, claim(ann, KEY, { since: Date.now() })]]));
    assert.equal(page.box.inert, true);
    assert.equal(button.disabled, true);
    assert.match(button.textContent, /^Kept by Ann since /);
    assert.match(page.status(), /^Ann keeps Category since .*\. The field is read-only for you\.$/);
    page.render(new Map());
    assert.equal(page.box.inert, false);
    page.form.destroy();
});

test('with claims off, the field has no claim control', async () => {
    const page = await presence({ softLocks: null, claims: null });
    page.render(new Map());
    assert.equal(page.field.children.some((node) => node.slot === 'actions'), false);
    page.form.destroy();
});

test("a claim's end and start time count in the reader's clock (the holder's clock can be wrong)", () => {
    const now = 1_000_000;
    // The holder's clock is 3 minutes slow: the claim of 60 s ends in the past of this page's clock.
    const slow = { ...claim(ann, KEY, { since: now - 180_000, until: now - 120_000 }), offset: 180_000 };
    const holder = holdersOf([[12, slow]], 'page', { now }).get(KEY);
    assert.equal(holder?.kind, 'claim');
    assert.equal(holder.shownSince, now);
});

test('a claim ends for the others when its scope closes, and when the user may not change the field any more', async () => {
    const page = await presence({ softLocks: null, claims: { max: 60_000 } });
    page.render(new Map());
    const button = page.field.children.find((node) => node.slot === 'actions');
    button.onclick();
    assert.equal(page.locks().length, 1);
    page.writable.mayWrite = () => false;
    page.render(new Map());
    assert.deepEqual(page.locks(), [], 'a field that became protected: the claim ends');
    page.writable.mayWrite = () => true;
    page.render(new Map());
    page.field.children.findLast((node) => node.slot === 'actions').onclick();
    assert.equal(page.locks().length, 1);
    page.form.destroy();
    assert.deepEqual(page.locks(), [], 'a closed slideout (destroy) ends its claims');
});

test('a claim that a moderator ended holds nothing, also while the holder still has it; a later claim holds', () => {
    const now = 1_000_000;
    const ended = createEndedClaims();
    // The message names the claim's start in the holder's clock: the result does not depend on when
    // this page gets it, or on this page's clock.
    ended.end({ userId: 1, sc: 'page', k: KEY, since: now - 5000 }, now + 60_000);
    const states = [[12, { ...claim({ id: '1', name: 'Ann' }, KEY, { since: now - 5000 }), offset: 30_000 }]];
    assert.equal(holdersOf(states, 'page', { now, ended }).size, 0, 'the ended claim holds nothing');
    const later = [[12, claim({ id: '1', name: 'Ann' }, KEY, { since: now - 4999 })]];
    assert.equal(holdersOf(later, 'page', { now, ended }).get(KEY)?.kind, 'claim', 'a claim after the end holds');
    // Another member's claim of the same field is not ended.
    const other = [[13, claim({ id: '2', name: 'Bob' }, KEY, { since: now - 5000 })]];
    assert.equal(holdersOf(other, 'page', { now, ended }).size, 1);
    // An old end is forgotten when a new one comes.
    const short = createEndedClaims({ keep: 1000 });
    short.end({ userId: 1, sc: 'page', k: KEY, since: 5 }, now);
    short.end({ userId: 2, sc: 'page', k: KEY, since: 7 }, now + 2000);
    assert.equal(short.endOf(1, 'page', KEY), null);
    assert.deepEqual(short.endOf('2', 'page', KEY), { since: 7, by: null, at: now + 2000 });
});

test("a moderator's claim control ends another member's claim; a member's control stays disabled", async () => {
    const calls = [];
    const session = { moderates: () => true, endClaim: async (...args) => calls.push(args) > 0, endedClaims: createEndedClaims() };
    const page = await presence({ softLocks: null, claims: { max: 60_000 }, session });
    const ann1 = { id: '1', name: 'Ann' };
    const since = Date.now() - 1000;
    const held = new Map([[page.me + 1, claim(ann1, KEY, { since })]]);
    page.render(held);
    const button = page.field.children.find((node) => node.slot === 'actions');
    assert.equal(page.box.inert, true, 'the field is read-only for the moderator too');
    assert.equal(button.disabled, false, 'the moderator can use the control');
    assert.equal(button['@aria-label'], 'End the claim of Ann on Category');
    assert.match(button.textContent, /^Kept by Ann since .* · End claim$/);
    button.onclick();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls, [['1', 'page', KEY, since]], "the request names the claim's start");
    // The server message arrives: the claim holds nothing, although Ann's awareness still has it.
    session.endedClaims.end({ userId: 1, sc: 'page', k: KEY, since, by: { name: 'Mo' } });
    page.render(held);
    assert.equal(page.box.inert, false, 'the field is free again');
    assert.equal(button['@aria-label'], 'Keep Category for me');
    page.form.destroy();

    const member = await presence({ softLocks: null, claims: { max: 60_000 }, session: { ...session, moderates: () => false, endedClaims: createEndedClaims() } });
    member.render(new Map([[member.me + 1, claim(ann1, KEY, { since: Date.now() - 1000 })]]));
    const control = member.field.children.find((node) => node.slot === 'actions');
    assert.equal(control.disabled, true, 'a member without the moderate permission cannot end the claim');
    control.onclick();
    assert.equal(calls.length, 1);
    member.form.destroy();
});

test("the holder's page releases a claim that a moderator ended, and tells the user", async () => {
    const notices = [];
    const session = { context: { userId: 5 }, notify: (text) => notices.push(text), endedClaims: createEndedClaims() };
    const page = await presence({ softLocks: null, claims: { max: 60_000 }, session });
    page.render(new Map());
    page.field.children.find((node) => node.slot === 'actions').onclick();
    assert.equal(page.locks().length, 1);
    session.endedClaims.end({ userId: 5, sc: 'page', k: KEY, since: page.locks()[0].since, by: { name: 'Mo' } });
    page.render(new Map());
    assert.deepEqual(page.locks(), [], 'the claim ends');
    assert.deepEqual(notices, ['Mo ended your claim on Category.']);
    page.form.destroy();
});

test('a lock with a forged start time, and a claim with a forged end time or length, hold nothing', () => {
    const now = 1_000_000_000;
    const max = 60_000;
    const held = (lock, options = {}) => holdersOf([[12, { user: ann, s: { p: KEY, sc: 'page' }, lk: [{ k: KEY, sc: 'page', ...lock }] }]], 'page', { now, maxClaim: max, ...options }).size;
    assert.equal(held({ kind: 'claim', since: now - 1000, until: now - 1000 + max }), 1, 'an honest claim holds');
    // The server takes the start of a claim only as a whole number from 0: a moderator could not end these.
    for (const since of [0.5, -1, '5', null, undefined, Number.NaN, 2 ** 53]) {
        assert.equal(held({ kind: 'claim', since, until: now + 1000 }), 0, `claim since ${since}`);
        assert.equal(held({ kind: 'soft', since }), 0, `soft lock since ${since}`);
    }
    for (const until of [1e300, now + 0.5, Infinity, '9999999999', null]) assert.equal(held({ kind: 'claim', since: now - 1000, until }), 0, `until ${until}`);
    assert.equal(held({ kind: 'claim', since: now - 1000, until: now + max }), 0, 'a claim longer than the maximum time');
    assert.equal(held({ kind: 'claim', since: now, until: now }), 0, 'a claim without a length');
    // A start far in the future would keep the field without an end.
    assert.equal(held({ kind: 'claim', since: now + 10 * max, until: now + 11 * max }), 0, 'a claim that starts in the future');
    assert.equal(held({ kind: 'claim', since: now + 1000, until: now + 1000 + max }), 1, "a small difference of the clocks is not a forged start");
    // Without a maximum time of this page, the longest setting counts (24 hours).
    assert.equal(held({ kind: 'claim', since: now - 1000, until: now - 1000 + 86_400_000 }, { maxClaim: undefined }), 1);
    assert.equal(held({ kind: 'claim', since: now - 1000, until: now + 86_400_000 }, { maxClaim: undefined }), 0);
});

test("a page ignores a claim that is longer than its own maximum time, and obeys one within it", async () => {
    const page = await presence({ softLocks: null, claims: { max: 60_000 } });
    const since = Date.now() - 1000;
    page.render(new Map([[page.me + 1, claim(ann, KEY, { since, until: since + 60_001 })]]));
    assert.equal(page.box.inert, false);
    page.render(new Map([[page.me + 1, claim(ann, KEY, { since, until: since + 60_000 })]]));
    assert.equal(page.box.inert, true);
    page.form.destroy();
});

test('a claim ends when its field leaves the form of the holder, not when Craft only draws the field again', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
        const page = await presence({ softLocks: null, claims: { max: 600_000 } });
        page.render(new Map());
        page.field.children.find((node) => node.slot === 'actions').onclick();
        assert.equal(page.locks().length, 1);
        const control = page.controls.get(KEY);
        // Craft draws the field again: one scan does not find the control, the next one does.
        page.controls.delete(KEY);
        page.render(new Map());
        mock.timers.tick(1000);
        page.controls.set(KEY, control);
        page.render(new Map());
        mock.timers.tick(60_000);
        assert.equal(page.locks().length, 1, 'the claim holds');
        // A condition of the field layout hides the field: the control does not come back.
        page.controls.delete(KEY);
        page.render(new Map());
        assert.equal(page.locks().length, 1);
        mock.timers.tick(5000);
        assert.deepEqual(page.locks(), [], 'the claim ends for the other members');
        page.form.destroy();
    } finally {
        mock.timers.reset();
    }
});

test('a claim ends at once when its field is protected for the holder, also without its control', async () => {
    const page = await presence({ softLocks: null, claims: { max: 600_000 } });
    page.render(new Map());
    page.field.children.find((node) => node.slot === 'actions').onclick();
    page.controls.delete(KEY);
    page.writable.mayWrite = () => false;
    page.render(new Map());
    const locks = page.locks();
    page.form.destroy();
    assert.deepEqual(locks, []);
});

test('a page obeys only the kinds of lock that its own settings have on', async () => {
    // A member who turns a feature on in their own page (a changed client) locks nothing for the others.
    const both = (me) => new Map([[me + 1, { ...claim(ann, KEY, { soft: true }) }]]);
    const off = await presence({ softLocks: null, claims: null });
    off.render(both(off.me));
    assert.equal(off.box.inert, false, 'soft locks and claims off: the remote soft lock and claim do nothing');
    off.form.destroy();

    const claimsOff = await presence({ softLocks: { idle: 0 }, claims: null });
    claimsOff.render(new Map([[claimsOff.me + 1, claim(ann, KEY)]]));
    assert.equal(claimsOff.box.inert, false, 'claims off: a remote claim does nothing');
    claimsOff.render(both(claimsOff.me));
    assert.equal(claimsOff.box.inert, true, 'the soft lock still counts');
    claimsOff.form.destroy();

    const softOff = await presence({ softLocks: null, claims: { max: 60_000 } });
    softOff.render(new Map([[softOff.me + 1, focus(ann, KEY, { since: Date.now() })]]));
    assert.equal(softOff.box.inert, false, 'soft locks off: a remote soft lock does nothing');
    softOff.form.destroy();
});
