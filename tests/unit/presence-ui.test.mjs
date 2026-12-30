// Unit test of the presence bar and the notices (resources/js/presence-ui.js) on a small fake DOM:
// the live region of the bar, sticky notices, the room of a notice and the close button,
// and the menu with the caret preference.
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

/** A fake element: children, attributes, dataset, simple selectors (tag, .class, .class[data-x], #id). */
class Element {
    constructor(tag) {
        this.nodeType = 1;
        this.tagName = tag.toUpperCase();
        this.children = [];
        this.parent = null;
        this.attributes = {};
        this.dataset = {};
        this.style = {};
        this.listeners = {};
        this.className = '';
        this.id = '';
    }
    setAttribute(name, value) {
        this.attributes[name] = String(value);
    }
    getAttribute(name) {
        return this.attributes[name] ?? null;
    }
    removeAttribute(name) {
        delete this.attributes[name];
    }
    hasAttribute(name) {
        return name in this.attributes;
    }
    toggleAttribute(name, force) {
        if (force ?? !this.hasAttribute(name)) this.attributes[name] = '';
        else delete this.attributes[name];
    }
    contains(node) {
        for (let n = node; n; n = n.parent) if (n === this) return true;
        return false;
    }
    focus() {
        focused = this;
    }
    getBoundingClientRect() {
        return this.rect ?? { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 };
    }
    dispatch(type, event = {}) {
        for (const fn of this.listeners[type] ?? []) fn({ type, target: this, ...event });
    }
    adopt(item) {
        const node = typeof item === 'string' ? { nodeType: 3, text: item, parent: null } : item;
        if (node.parent) node.remove?.();
        node.parent = this;
        return node;
    }
    append(...items) {
        this.children.push(...items.map((item) => this.adopt(item)));
    }
    prepend(...items) {
        this.children.unshift(...items.map((item) => this.adopt(item)));
    }
    replaceChildren(...items) {
        for (const child of this.children) child.parent = null;
        this.children = [];
        this.append(...items);
    }
    remove() {
        if (!this.parent) return;
        this.parent.children = this.parent.children.filter((child) => child !== this);
        this.parent = null;
    }
    get textContent() {
        return this.children.map((child) => (child.nodeType === 3 ? child.text : child.textContent)).join('');
    }
    set textContent(text) {
        this.replaceChildren(String(text));
    }
    addEventListener(type, fn) {
        (this.listeners[type] ??= []).push(fn);
    }
    click() {
        for (const fn of this.listeners.click ?? []) fn({ type: 'click', target: this });
    }
    matches(selector) {
        if (/^[a-z]+$/.test(selector)) return this.tagName === selector.toUpperCase();
        const m = selector.match(/^(?:#([\w-]+)|\.([\w-]+))(?:\[data-([\w-]+)\])?$/);
        if (!m) throw new Error(`The fake DOM does not know the selector ${selector}`);
        if (m[1]) return this.id === m[1];
        if (!this.className.split(' ').includes(m[2])) return false;
        return !m[3] || m[3] in this.dataset;
    }
    *descendants() {
        for (const child of this.children) {
            if (child.nodeType !== 1) continue;
            yield child;
            yield* child.descendants();
        }
    }
    querySelectorAll(selector) {
        return [...this.descendants()].filter((el) => el.matches(selector));
    }
    querySelector(selector) {
        return this.querySelectorAll(selector)[0] ?? null;
    }
}

let focused = null;
const events = new EventTarget();
const root = new Element('html');
const head = new Element('head');
const body = new Element('body');
root.append(head, body);
const windowEvents = new EventTarget();
globalThis.window = { addEventListener: (...args) => windowEvents.addEventListener(...args), removeEventListener: (...args) => windowEvents.removeEventListener(...args) };
globalThis.innerHeight = 800;
globalThis.history = { state: null };
globalThis.document = {
    documentElement: root,
    head,
    body,
    createElement: (tag) => new Element(tag),
    getElementById: (id) => root.querySelector(`#${id}`),
    querySelector: (selector) => root.querySelector(selector),
    querySelectorAll: (selector) => root.querySelectorAll(selector),
    addEventListener: (...args) => events.addEventListener(...args),
    removeEventListener: (...args) => events.removeEventListener(...args),
    dispatchEvent: (event) => events.dispatchEvent(event),
    get activeElement() {
        return focused;
    },
};

const { barBottom, clearNotices, createPresenceUi, showCarets, showNotice } = await import('../../resources/js/presence-ui.js');
/** A fake session of user 1 in room r1. */
const session = () => ({ context: { room: 'r1', userId: 1 }, transport: { fallback: () => false, roleOf: () => 'edit' } });
const notices = () => document.querySelectorAll('.mp-notice').map((n) => n.textContent);
const reset = () => document.querySelectorAll('.mp-notice').forEach((n) => n.remove());

test('only the label of the presence bar is a live region', () => {
    const ui = createPresenceUi(session());
    const bar = document.querySelector('.mp-bar');
    assert.notEqual(bar.getAttribute('role'), 'status');
    assert.equal(bar.getAttribute('aria-label'), 'Live co-editing');
    assert.equal(bar.querySelector('.mp-bar__label').getAttribute('role'), 'status');
    assert.equal(bar.querySelector('.mp-bar__people').getAttribute('role'), 'presentation');
    assert.equal(bar.querySelector('.mp-bar__dot').getAttribute('aria-hidden'), 'true');

    document.dispatchEvent(new CustomEvent('multiplayer:status', { detail: { room: 'r1', state: 'ready' } }));
    document.dispatchEvent(new CustomEvent('multiplayer:members', { detail: { room: 'r1', members: [{ id: 1, name: 'Ann Lee' }, { id: 2, name: 'Bo Kim' }] } }));
    assert.equal(bar.querySelector('.mp-bar__label').textContent, 'Live with Bo Kim');
    // The avatars show the initials; the names are in the label and in the names of the buttons.
    assert.equal(bar.querySelector('.mp-bar__people').textContent, 'ALBK');
    ui.destroy();
    assert.equal(document.querySelector('.mp-bar'), null);
});

test('a notice that is not sticky does not remove a sticky one', () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
        showNotice('Changed outside', { sticky: true, room: 'r1' });
        showNotice('Saved', { room: 'r1' });
        assert.deepEqual(notices(), ['Saved', 'Changed outside']);
        mock.timers.tick(8001);
        assert.deepEqual(notices(), ['Changed outside']);
        // A new message replaces the old message of its kind.
        showNotice('Saved again', { room: 'r1' });
        showNotice('Saved a third time', { room: 'r1' });
        assert.deepEqual(notices(), ['Saved a third time', 'Changed outside']);
        // A sticky message replaces both.
        showNotice('Access changed', { sticky: true, room: 'r1' });
        assert.deepEqual(notices(), ['Access changed']);
        mock.timers.tick(60000);
        assert.deepEqual(notices(), ['Access changed']);
    } finally {
        mock.timers.reset();
        reset();
    }
});

test('a page with another room removes the notices of the old room', () => {
    showNotice('Room one', { sticky: true, room: 'r1' });
    showNotice('No room', { sticky: false });
    clearNotices('r1');
    assert.deepEqual(notices(), ['No room', 'Room one']);
    clearNotices('r2');
    assert.deepEqual(notices(), ['No room']);
    showNotice('Room one again', { sticky: true, room: 'r1' });
    clearNotices(null);
    assert.deepEqual(notices(), []);
    reset();
});

test('the close button removes the notice', () => {
    const notice = showNotice('Changed outside', { sticky: true, room: 'r1', href: 'https://example.test/e', linkText: 'Open the entry' });
    const close = notice.querySelector('.mp-notice__close');
    // A real button: the keyboard reaches it, and Enter and Space click it.
    assert.equal(close.tagName, 'BUTTON');
    assert.equal(close.type, 'button');
    assert.equal(close.getAttribute('aria-label'), 'Close the message');
    // The button has no text: the notice's text is the message and the link.
    assert.equal(notice.textContent, 'Changed outsideOpen the entry');
    close.click();
    assert.deepEqual(notices(), []);
});

test('a notice links only to http(s)', () => {
    const notice = showNotice('Applied', { href: 'javascript:alert(1)', linkText: 'Open' });
    assert.equal(notice.querySelectorAll('a').length, 0);
    reset();
});

test('the menu of the bar has a checkbox for each option, and closes with Escape or when the focus leaves', () => {
    const changes = [];
    const ui = createPresenceUi(
        session(),
        { options: [{ label: 'Show other people’s carets', checked: true, onChange: (value) => changes.push(value) }] },
    );
    const bar = document.querySelector('.mp-bar');
    const button = bar.querySelector('.mp-bar__more');
    const panel = bar.querySelector('.mp-bar__menu');
    assert.equal(button.tagName, 'BUTTON');
    assert.equal(button.getAttribute('aria-label'), 'Co-editing options');
    assert.equal(button.getAttribute('aria-controls'), panel.id);
    assert.equal(button.getAttribute('aria-expanded'), 'false');
    assert.equal(panel.hidden, true);

    button.click();
    assert.equal(panel.hidden, false);
    assert.equal(button.getAttribute('aria-expanded'), 'true');

    // A checkbox in a label: its accessible name is the label, its state is `checked`.
    const box = panel.querySelector('input');
    assert.equal(box.type, 'checkbox');
    assert.equal(box.checked, true);
    assert.equal(box.parent.tagName, 'LABEL');
    assert.equal(box.parent.textContent, 'Show other people’s carets');
    box.checked = false;
    box.dispatch('change');
    assert.deepEqual(changes, [false]);

    // Escape closes the menu, and goes no further (a slideout under it stays open). The page hears the
    // key first (capture), wherever the focus is.
    const escape = () => {
        const event = new Event('keydown');
        let stopped = false;
        Object.assign(event, { key: 'Escape', stopPropagation: () => (stopped = true) });
        document.dispatchEvent(event);
        return stopped;
    };
    focused = box;
    assert.equal(escape(), true);
    assert.equal(panel.hidden, true);
    assert.equal(button.getAttribute('aria-expanded'), 'false');
    assert.equal(focused, button, 'the focus goes back to the button');
    assert.equal(escape(), false, 'Escape with the menu closed is the page\'s key');

    // Safari does not focus a button on a click: the focus is outside the bar, and Escape still closes
    // the menu. The focus stays where it is.
    button.click();
    focused = body;
    assert.equal(escape(), true);
    assert.equal(panel.hidden, true);
    assert.equal(focused, body);
    // The focus on the button (Chrome after a click).
    button.click();
    focused = button;
    assert.equal(escape(), true);
    assert.equal(panel.hidden, true);

    // The focus that goes to an element outside the bar closes the menu; a move inside the bar does not.
    const focusIn = (target) => {
        const event = new Event('focusin');
        Object.defineProperty(event, 'target', { value: target });
        document.dispatchEvent(event);
    };
    button.click();
    focusIn(box);
    assert.equal(panel.hidden, false);
    // A pointer press on the text of a label takes the focus off the button and gives it to no element
    // (Chrome). The menu stays open: the click that follows changes the checkbox.
    bar.dispatch('focusout', { relatedTarget: null });
    assert.equal(panel.hidden, false);
    const outside = new Element('input');
    body.append(outside);
    focusIn(outside);
    assert.equal(panel.hidden, true);
    outside.remove();
    ui.destroy();
    button.click();
    focusIn(outside);
    assert.equal(panel.hidden, false, 'a bar that is gone does not listen');
    assert.equal(escape(), false, 'and it does not take the Escape key');
});

test('a bar without options has no menu', () => {
    const ui = createPresenceUi(session());
    assert.equal(document.querySelector('.mp-bar__more'), null);
    ui.destroy();
});

test('hidden carets: one attribute on the page, and a rule that hides carets and selections only', () => {
    showCarets(false);
    assert.equal(document.documentElement.hasAttribute('data-mp-carets-hidden'), true);
    createPresenceUi(session()).destroy();
    const css = document.getElementById('mp-styles').textContent;
    assert.match(css, /html\[data-mp-carets-hidden\] :is\(\.mp-caret, \.mp-selection\) \{ display: none; \}/);
    showCarets(true);
    assert.equal(document.documentElement.hasAttribute('data-mp-carets-hidden'), false);
});

test('the avatars of the others are buttons with a name and a pressed state; the own avatar is hidden from screen readers', () => {
    const followed = [];
    const ui = createPresenceUi(session(), { onFollow: (member) => followed.push(member.id) });
    document.dispatchEvent(new CustomEvent('multiplayer:members', { detail: { room: 'r1', members: [{ id: 1, name: 'Ann Lee' }, { id: 2, name: 'Bo Kim' }] } }));
    const people = document.querySelector('.mp-bar__people');
    assert.equal(people.getAttribute('aria-hidden'), null);
    const [self, other] = people.children;
    assert.equal(self.tagName, 'SPAN');
    assert.equal(self.getAttribute('aria-hidden'), 'true', 'the own avatar only repeats the label');
    assert.equal(other.tagName, 'BUTTON');
    assert.equal(other.getAttribute('aria-label'), 'Follow Bo Kim');
    assert.equal(other.getAttribute('aria-pressed'), 'false');
    other.click();
    assert.deepEqual(followed, [2]);
    ui.destroy();
});

test('a focused avatar keeps the focus when the bar draws the avatars again', () => {
    const ui = createPresenceUi(session(), { onFollow: () => {} });
    document.dispatchEvent(new CustomEvent('multiplayer:members', { detail: { room: 'r1', members: [{ id: 1, name: 'Ann Lee' }, { id: 2, name: 'Bo Kim' }] } }));
    const old = document.querySelector('.mp-bar__people').children[1];
    old.focus();
    // A click on an avatar focuses it, and starts follow mode: the bar draws the avatars again.
    ui.setFollowing({ id: 2, name: 'Bo Kim' }, () => {});
    const avatar = document.querySelector('.mp-bar__people').children[1];
    assert.notEqual(avatar, old);
    assert.equal(focused, avatar);
    ui.destroy();
});

test('while the page follows, the avatar is pressed and the indicator names the member, with a stop button', () => {
    let stopped = 0;
    const ui = createPresenceUi(session(), { onFollow: () => {} });
    document.dispatchEvent(new CustomEvent('multiplayer:members', { detail: { room: 'r1', members: [{ id: 1, name: 'Ann Lee' }, { id: 2, name: 'Bo Kim' }] } }));
    ui.setFollowing({ id: 2, name: 'Bo Kim' }, () => stopped++);
    assert.equal(document.querySelector('.mp-bar__people').children[1].getAttribute('aria-pressed'), 'true');
    const box = document.querySelector('.mp-follow');
    assert.equal(box.querySelector('.mp-follow__text').textContent, 'You follow Bo Kim');
    // The indicator comes with its text, so a screen reader would not read it as a live region: the
    // page's live region tells it.
    assert.equal(box.querySelectorAll('span').some((el) => el.getAttribute('role') === 'status'), false);
    assert.equal(document.querySelector('.mp-announce').textContent, 'You follow Bo Kim');
    const stop = box.querySelector('button');
    assert.equal(stop.textContent, 'Stop following');
    stop.click();
    assert.equal(stopped, 1);
    ui.setFollowing(null);
    assert.equal(document.querySelector('.mp-follow'), null);
    assert.equal(document.querySelector('.mp-announce').textContent, '', 'the same member again is a new text');
    assert.equal(document.querySelector('.mp-bar__people').children[1].getAttribute('aria-pressed'), 'false');
    // The indicator goes with the bar.
    ui.setFollowing({ id: 2, name: 'Bo Kim' }, () => {});
    ui.destroy();
    assert.equal(document.querySelector('.mp-follow'), null);
});

test('a menu action is a button that closes the menu and runs', () => {
    let ended = 0;
    const ui = createPresenceUi(
        session(),
        { options: [{ label: 'End session for everyone', onClick: () => ended++ }] },
    );
    const bar = document.querySelector('.mp-bar');
    const panel = bar.querySelector('.mp-bar__menu');
    bar.querySelector('.mp-bar__more').click();
    const action = panel.querySelector('.mp-bar__action');
    assert.equal(action.tagName, 'BUTTON');
    assert.equal(action.textContent, 'End session for everyone');
    action.click();
    assert.equal(ended, 1);
    assert.equal(panel.hidden, true);
    ui.destroy();
    reset();
});

test('a moderator\'s menu has "Remove {name}" for each other member, and it follows the members', () => {
    const removed = [];
    const ui = createPresenceUi(session(), { onRemove: (member) => removed.push(member.id) });
    const bar = document.querySelector('.mp-bar');
    const labels = () => [...bar.querySelectorAll('.mp-bar__action')].map((button) => button.textContent);
    // Only a moderator's bar has a menu for this: without options it still has one.
    assert.ok(bar.querySelector('.mp-bar__more'));
    assert.deepEqual(labels(), []);
    const members = (list) => document.dispatchEvent(new CustomEvent('multiplayer:members', { detail: { room: 'r1', members: list } }));
    members([{ id: 1, name: 'Ann Lee' }, { id: 2, name: 'Bo Kim' }, { id: 3, name: 'Cy Ray' }]);
    assert.deepEqual(labels(), ['Remove Bo Kim', 'Remove Cy Ray']);
    const first = bar.querySelector('.mp-bar__action');
    // The same members keep the same buttons.
    members([{ id: 1, name: 'Ann Lee' }, { id: 2, name: 'Bo Kim' }, { id: 3, name: 'Cy Ray' }]);
    assert.equal(bar.querySelector('.mp-bar__action'), first);
    bar.querySelector('.mp-bar__more').click();
    first.click();
    assert.deepEqual(removed, [2]);
    assert.equal(bar.querySelector('.mp-bar__menu').hidden, true);
    members([{ id: 1, name: 'Ann Lee' }, { id: 3, name: 'Cy Ray' }]);
    assert.deepEqual(labels(), ['Remove Cy Ray']);
    ui.destroy();
    reset();
});

test('without onRemove and options, the bar has no menu', () => {
    const ui = createPresenceUi(session());
    assert.equal(document.querySelector('.mp-bar__more'), null);
    ui.destroy();
    reset();
});

test('the list of the notices is a live region that is there before the first notice', () => {
    document.querySelector('.mp-notices')?.remove();
    document.querySelector('.mp-announce')?.remove();
    const ui = createPresenceUi(session());
    const list = document.querySelector('.mp-notices');
    assert.equal(list.getAttribute('role'), 'status');
    // Only the new notice is read, not the sticky one under it again.
    assert.equal(list.getAttribute('aria-atomic'), 'false');
    assert.ok(document.querySelector('.mp-announce'), 'the live region of announce() is there too');
    const notice = showNotice('Saved', { room: 'r1' });
    assert.equal(notice.parent, list);
    assert.equal(notice.getAttribute('role'), null, 'a notice is not a live region of its own');
    ui.destroy();
    assert.equal(document.querySelector('.mp-notices'), list, 'a notice can stay after the session');
    reset();
});

test('a notice stays while the pointer or the focus is on it', () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
        const notice = showNotice('Saved', { room: 'r1' });
        mock.timers.tick(7000);
        notice.dispatch('pointerenter');
        mock.timers.tick(60_000);
        assert.deepEqual(notices(), ['Saved']);
        notice.dispatch('focusin');
        notice.dispatch('pointerleave');
        mock.timers.tick(60_000);
        assert.deepEqual(notices(), ['Saved'], 'the focus is still on its close button');
        notice.dispatch('focusout');
        mock.timers.tick(7999);
        assert.deepEqual(notices(), ['Saved']);
        mock.timers.tick(1);
        assert.deepEqual(notices(), []);
    } finally {
        mock.timers.reset();
        reset();
    }
});

test('the bar writes its status text only when the text changes', () => {
    const ui = createPresenceUi(session());
    const members = () => document.dispatchEvent(new CustomEvent('multiplayer:members', { detail: { room: 'r1', members: [{ id: 1, name: 'Ann Lee' }, { id: 2, name: 'Bo Kim' }] } }));
    document.dispatchEvent(new CustomEvent('multiplayer:status', { detail: { room: 'r1', state: 'ready' } }));
    members();
    const label = document.querySelector('.mp-bar__label');
    const [text] = label.children;
    assert.equal(label.textContent, 'Live with Bo Kim');
    // The same text again: some screen readers would read it again.
    members();
    assert.equal(label.children[0], text);
    ui.destroy();
});

test('the bar goes above the footers of Craft that it would cover', () => {
    const rect = (left, top, right, bottom) => ({ left, top, right, bottom, width: right - left, height: bottom - top });
    const bar = rect(1000, 748, 1184, 784);
    // No footer (a narrow window: Craft hides its strip, which then has no height).
    assert.equal(barBottom(bar, [], 800), 16);
    assert.equal(barBottom(bar, [rect(0, 800, 1200, 800)], 800), 16);
    // Craft's strip at the bottom, 40 px: the bar is 8 px above it.
    const strip = rect(0, 760, 1200, 800);
    assert.equal(barBottom(bar, [strip], 800), 48);
    // The Save bar above the strip, under the bar: the bar goes above both, in any order.
    const save = rect(200, 713, 1200, 760);
    assert.equal(barBottom(bar, [save, strip], 800), 95);
    // The Save bar ends left of the bar (the details pane is right of it): the bar stays above the strip.
    assert.equal(barBottom(bar, [strip, rect(200, 713, 900, 760)], 800), 48);
    // A footer far above the bar does not move it.
    assert.equal(barBottom(bar, [strip, rect(0, 300, 1200, 340)], 800), 48);
});

test('the bar and the notices are placed above Craft\'s strip, again after a resize', () => {
    const strip = new Element('div');
    strip.className = 'cp-global-footer';
    strip.rect = { left: 0, top: 760, right: 1200, bottom: 800, width: 1200, height: 40 };
    body.append(strip);
    const ui = createPresenceUi(session());
    const bar = document.querySelector('.mp-bar');
    const list = document.querySelector('.mp-notices');
    assert.equal(bar.style.bottom, '16px', 'a bar without a size covers nothing');
    bar.rect = { left: 1000, top: 748, right: 1184, bottom: 784, width: 184, height: 36 };
    windowEvents.dispatchEvent(new Event('resize'));
    assert.equal(bar.style.bottom, '48px');
    assert.equal(list.style.bottom, '92px', 'the notices stay above the bar');
    // Craft hides the strip in a narrow window.
    strip.rect = { left: 0, top: 800, right: 1200, bottom: 800, width: 1200, height: 0 };
    document.dispatchEvent(new CustomEvent('multiplayer:members', { detail: { room: 'r1', members: [] } }));
    assert.equal(bar.style.bottom, '16px');
    ui.destroy();
    strip.rect = { left: 0, top: 760, right: 1200, bottom: 800, width: 1200, height: 40 };
    windowEvents.dispatchEvent(new Event('resize'));
    assert.equal(bar.style.bottom, '16px', 'a bar that is gone does not listen');
    strip.remove();
});

test('the legend of the author colors: a list of the users with their colors, while the checkbox is on', () => {
    let people = [{ id: 1, name: 'Ada' }, { id: 7, name: 'Marco' }];
    const ui = createPresenceUi(session(), { options: [{ label: 'Show author colors', checked: false, onChange() {}, legend: () => people }] });
    const bar = document.querySelector('.mp-bar');
    const box = bar.querySelector('input');
    const list = bar.querySelector('.mp-bar__legend');
    assert.equal(list.tagName, 'UL');
    assert.equal(list.getAttribute('aria-label'), 'Author colors');
    assert.equal(list.hidden, true, 'no legend while the colors are off');
    assert.equal(box.hasAttribute('aria-describedby'), false);

    bar.querySelector('.mp-bar__more').click();
    box.checked = true;
    box.dispatch('change');
    assert.equal(list.hidden, false);
    assert.equal(box.getAttribute('aria-describedby'), list.id, 'a screen reader reads the names at the checkbox');
    assert.deepEqual(list.children.map((item) => item.textContent), ['Ada (you)', 'Marco']);
    const swatches = list.querySelectorAll('.mp-bar__swatch');
    assert.equal(swatches.length, 2);
    assert.ok(swatches.every((swatch) => swatch.getAttribute('aria-hidden') === 'true' && swatch.style.background));
    assert.notEqual(swatches[0].style.background, swatches[1].style.background);

    // A new member while the menu is open: the legend follows. A user without a name is "Someone".
    people = [...people, { id: 9, name: null }];
    document.dispatchEvent(new CustomEvent('multiplayer:members', { detail: { room: 'r1', members: [] } }));
    assert.deepEqual(list.children.map((item) => item.textContent), ['Ada (you)', 'Marco', 'Someone']);

    box.checked = false;
    box.dispatch('change');
    assert.equal(list.hidden, true);
    assert.equal(box.hasAttribute('aria-describedby'), false);
    ui.destroy();
});
