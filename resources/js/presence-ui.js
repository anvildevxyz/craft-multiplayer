// Presence bar: a small panel at the bottom right of a room's page, above Craft's footers. It shows the
// connection state and one avatar for each user in the room, in the color of that user's caret, with a
// menu and the follow indicator. Also the notices above the bar, the announcer for screen readers, and
// the user's choices to show carets and author colors.

import { colorOf, initials } from './avatars.js';
import { t } from './i18n.js';

const STATES = {
    connecting: { label: () => t('Connecting…'), tone: 'wait' },
    // render() writes the text for this state: it names the others in the room.
    ready: { tone: 'live' },
    offline: { label: () => t('Offline. Your changes sync when the connection is back.'), tone: 'off' },
    error: { label: () => t('You cannot join this room. You edit alone.'), tone: 'off' },
    local: { label: () => t('Real-time sync is off. You edit alone.'), tone: 'off' },
    denied: { label: () => t('You do not have permission to co-edit. You edit alone.'), tone: 'off' },
    deniedSection: { label: () => t('You edit alone: you do not have the co-edit permission for this section.'), tone: 'off' },
    // The room has the most editors that the setting `maxEditors` allows.
    full: { label: () => t('This live session is full: you edit alone.'), tone: 'off' },
};

// A message that is not sticky shows for this time (ms).
const NOTICE_TIME = 8000;

// The bar is this far from the bottom of the window, or this far above a footer of Craft (px). The
// notices are NOTICE_RISE above the bottom of the bar.
const BAR_BOTTOM = 16;
const BAR_GAP = 8;
const NOTICE_RISE = 44;
// Craft's footers: the strip at the bottom of the window (the sidebar toggle, the version with the
// update dot, the status badges), and the footers of the page and of its content (the Save bar).
const FOOTERS = ['.cp-global-footer', '.cp-page__footer', '.cp-content__footer'];

/**
 * The distance of the presence bar from the bottom of the window (px), so that it covers none of
 * `footers` (rects). `bar` is the bar's rect. A footer counts only when the bar would lie on it: the bar
 * stays low next to a footer that ends left of it.
 */
export function barBottom(bar, footers, viewHeight) {
    let bottom = BAR_BOTTOM;
    // From the lowest footer up: the bar that goes above one footer can meet the next.
    for (const rect of [...footers].sort((a, b) => b.bottom - a.bottom)) {
        const beside = rect.right <= bar.left || rect.left >= bar.right;
        const apart = rect.bottom <= viewHeight - bottom - bar.height || rect.top >= viewHeight - bottom;
        if (rect.height >= 1 && !beside && !apart) bottom = viewHeight - rect.top + BAR_GAP;
    }
    return bottom;
}

// Not `CSS`: that name would hide the global CSS (CSS.escape).
const STYLES = `
.mp-layer { position: absolute; inset: 0 auto auto 0; width: 0; height: 0; overflow: visible; pointer-events: none; z-index: 2; }
.mp-author-layer, .mp-comment-layer, .mp-comment-markers { position: absolute; inset: 0 auto auto 0; width: 0; height: 0; overflow: visible; pointer-events: none; z-index: 1; }
.mp-comment-mark { position: absolute; background: rgb(255 200 0 / 35%); border-bottom: 2px solid rgb(180 120 0); }
.mp-comment-add { position: fixed; z-index: 100; padding: 4px 10px; border: 1px solid rgb(0 0 0 / 15%); border-radius: 4px;
  background: #fff; color: #1f2933; font: 13px/1.4 system-ui, sans-serif; box-shadow: 0 2px 8px rgb(0 0 0 / 15%); cursor: pointer; }
.mp-comment-add:focus-visible { outline: 2px solid #2563eb; outline-offset: 2px; }
.mp-comment-box { position: fixed; z-index: 100; width: 320px; padding: 12px; border-radius: 6px; background: #fff;
  color: #1f2933; font: 13px/1.4 system-ui, sans-serif; box-shadow: 0 4px 16px rgb(0 0 0 / 20%); }
.mp-comment-box textarea { box-sizing: border-box; width: 100%; margin: 6px 0; font: inherit; }
.mp-comment-box textarea { padding: 6px 8px; border: 1px solid #cbd5e1; border-radius: 6px; }
.mp-comment-box button, .mp-comment-pop button { padding: 4px 12px; border: 1px solid #cbd5e1; border-radius: 6px; background: #f1f5f9; color: inherit; font: inherit; cursor: pointer; }
.mp-comment-box button:hover, .mp-comment-pop button:hover { background: #e2e8f0; }
.mp-comment-box__quote { margin: 0; font-style: italic; }
.mp-comment-box__error:empty { display: none; }
.mp-comment-box__error { margin: 0 0 6px; color: #b91c1c; }
.mp-comment-box__actions { display: flex; justify-content: flex-end; gap: 6px; }
.mp-comment-marker { position: absolute; box-sizing: border-box; padding: 0; border: 0; border-radius: 50% 50% 50% 0;
  background: rgb(180 120 0); pointer-events: auto; cursor: pointer; }
.mp-comment-marker:hover { background: rgb(140 92 0); }
.mp-comment-marker:focus-visible { outline: 2px solid #2563eb; outline-offset: 2px; }
.mp-comment-pop { position: fixed; z-index: 100; width: 320px; max-height: 50vh; overflow: auto; padding: 12px; border-radius: 6px;
  background: #fff; color: #1f2933; font: 13px/1.4 system-ui, sans-serif; box-shadow: 0 4px 16px rgb(0 0 0 / 20%); }
.mp-comment-pop__author { margin: 0 0 4px; font-weight: 600; }
.mp-comment-pop__body { margin: 0 0 8px; }
.mp-comment-quote { display: block; margin: 4px 0 0; padding: 0; border: 0; background: none; color: #52606d;
  font: inherit; font-style: italic; text-align: left; cursor: pointer; }
.mp-comment-quote:focus-visible { outline: 2px solid #2563eb; outline-offset: 2px; }
.mp-comment-quote--orphaned { color: #b91c1c; }
.mp-selection { position: absolute; opacity: .22; border-radius: 2px; }
.mp-caret { position: absolute; width: 2px; margin-left: -1px; border-radius: 1px; }
.mp-page-layer { position: fixed; inset: 0; pointer-events: none; z-index: 90; }
.mp-field-mark { position: absolute; }
.mp-field-ring { position: absolute; inset: -6px; border: 2px solid; border-radius: 8px; }
.mp-field-mark--locked .mp-field-ring { border-style: dashed; background: rgb(0 0 0 / .04); }
.mp-claim { font: 500 12px/1.4 system-ui, sans-serif; padding: 1px 8px; border: 1px solid #cdd3db; border-radius: 999px; background: #fff; color: #1f2937; cursor: pointer; }
.mp-claim--mine { background: #1f2937; border-color: #1f2937; color: #fff; }
.mp-claim--held { cursor: default; background: #f3f4f6; color: #374151; }
.mp-claim--end { cursor: pointer; border-color: #b91c1c; }
.mp-claim--end:hover, .mp-claim--end:focus-visible { background: #fef2f2; color: #991b1b; }
.mp-claim:disabled:not(.mp-claim--held) { opacity: .5; cursor: default; }
/* The free control shows on hover and keyboard focus only, so that the form stays calm. */
craft-field:not(:hover):not(:focus-within) > .mp-claim--free { opacity: 0; }
.mp-field-names { position: absolute; top: -16px; right: 6px; display: flex; gap: 4px; }
.mp-field-name { color: #fff; font: 600 11px/16px system-ui, sans-serif; padding: 0 6px; border-radius: 4px; white-space: nowrap; }
.mp-caret--field { z-index: 1; }
.mp-caret__name { position: absolute; bottom: 100%; left: -1px; padding: 1px 5px; border-radius: 3px 3px 3px 0;
  color: #fff; font: 600 11px/1.4 system-ui, sans-serif; white-space: nowrap; }
/* The time of the fade is in the element's animation-delay (awareness.js: LABEL_TIME, LABEL_FADE). */
.mp-caret__name--timed { animation: mp-name-out .3s linear both; }
@keyframes mp-name-out { to { opacity: 0; visibility: hidden; } }
.mp-bar { position: fixed; right: 16px; bottom: 16px; z-index: 1001; display: flex; align-items: center; gap: 8px;
  padding: 6px 10px; border-radius: 999px; background: #fff; color: #1f2937; font: 500 12px/1.2 system-ui, sans-serif;
  box-shadow: 0 1px 2px rgb(0 0 0 / .08), 0 4px 16px rgb(0 0 0 / .12); }
.mp-bar__dot { width: 8px; height: 8px; border-radius: 50%; background: #9ca3af; }
.mp-bar[data-tone="live"] .mp-bar__dot { background: #2f9e44; }
.mp-bar[data-tone="off"] .mp-bar__dot { background: #e5484d; }
.mp-bar__people { display: flex; }
.mp-bar__avatar { width: 24px; height: 24px; margin-left: -6px; border: 2px solid #fff; border-radius: 50%;
  display: grid; place-items: center; color: #fff; font: 600 10px/1 system-ui, sans-serif; }
.mp-bar__avatar:first-child { margin-left: 0; }
.mp-notices { position: fixed; right: 16px; bottom: 60px; z-index: 1000; display: flex; flex-direction: column; align-items: flex-end; gap: 8px; }
.mp-notice { position: relative; max-width: 360px; padding: 10px 38px 10px 14px; border-radius: 8px;
  background: #1f2937; color: #fff; font: 500 13px/1.4 system-ui, sans-serif; box-shadow: 0 4px 16px rgb(0 0 0 / .2); }
.mp-notice a { color: #93c5fd; margin-left: 6px; }
.mp-notice__close { position: absolute; top: 6px; right: 6px; width: 26px; height: 26px; padding: 0; border: 0; border-radius: 4px;
  background: none; color: #fff; font: 400 18px/26px system-ui, sans-serif; cursor: pointer; }
.mp-notice__close::before { content: "×"; }
.mp-notice__close:hover { background: rgb(255 255 255 / .15); }
.mp-notice__close:focus-visible { outline: 2px solid #93c5fd; outline-offset: 1px; }
.mp-bar__avatar[data-self] { outline: 2px solid #1f2937; outline-offset: -2px; }
.mp-bar__avatar[data-watch] { border-style: dashed; }
.mp-bar__more { width: 24px; height: 24px; padding: 0; border: 0; border-radius: 50%; background: none; color: #1f2937;
  font: 700 14px/24px system-ui, sans-serif; cursor: pointer; }
.mp-bar__more::before { content: "⋯"; }
.mp-bar__more:hover, .mp-bar__more[aria-expanded="true"] { background: #f3f4f6; }
:is(.mp-bar__more, .mp-bar__action, button.mp-bar__avatar, .mp-follow__stop):focus-visible { outline: 2px solid #2563eb; outline-offset: 1px; }
.mp-bar__menu { position: absolute; right: 0; bottom: calc(100% + 8px); min-width: 240px; padding: 8px 12px; border-radius: 8px;
  background: #fff; box-shadow: 0 1px 2px rgb(0 0 0 / .08), 0 4px 16px rgb(0 0 0 / .16); }
.mp-bar__option { display: flex; align-items: center; gap: 8px; padding: 4px 0; white-space: nowrap; cursor: pointer; }
.mp-bar__legend { margin: 0 0 4px 21px; padding: 0; list-style: none; }
.mp-bar__legend li { display: flex; align-items: center; gap: 6px; padding: 2px 0; white-space: nowrap; }
.mp-bar__swatch { flex: none; width: 10px; height: 10px; border-radius: 50%; }
.mp-bar__action { display: block; width: 100%; margin-top: 4px; padding: 4px 0; border: 0; background: none; color: #b42318;
  font: inherit; text-align: left; cursor: pointer; }
html[data-mp-carets-hidden] :is(.mp-caret, .mp-selection) { display: none; }
button.mp-bar__avatar { padding: 0; cursor: pointer; }
button.mp-bar__avatar[aria-pressed="true"] { box-shadow: 0 0 0 2px #1f2937; }
.mp-follow { position: fixed; top: 12px; left: 50%; transform: translateX(-50%); z-index: 1001; display: flex; align-items: center; gap: 10px;
  padding: 6px 6px 6px 14px; border: 2px solid; border-radius: 999px; background: #fff; color: #1f2937;
  font: 500 13px/1.2 system-ui, sans-serif; box-shadow: 0 4px 16px rgb(0 0 0 / .16); }
.mp-follow__stop { padding: 4px 10px; border: 0; border-radius: 999px; background: #1f2937; color: #fff; font: inherit; cursor: pointer; }
.mp-author { position: absolute; box-sizing: border-box; border-bottom: 2px solid var(--mp-author);
  background: color-mix(in srgb, var(--mp-author) 14%, transparent); }
.mp-author-tip { position: fixed; z-index: 1002; transform: translateY(calc(-100% - 4px)); pointer-events: none; }
.mp-author-note { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
`;

// The user's choice to show author colors. A flag and not only CSS: hidden colors are not
// measured at all.
let authorsOn = false;
const authorListeners = new Set();

/** Shows or hides the author colors on the page. */
export function showAuthors(on) {
    authorsOn = on;
    for (const fn of authorListeners) fn();
}

export const authorsShown = () => authorsOn;

/** fn runs when the choice changes; returns a function that ends it. */
export function onAuthorsShown(fn) {
    authorListeners.add(fn);
    return () => authorListeners.delete(fn);
}

/** Gives a control without text its name: for a screen reader, and as a tooltip. */
export function labelled(el, text) {
    el.setAttribute('aria-label', text);
    el.title = text;
    return el;
}

/**
 * The page's live region for announce(), visually hidden. Make it before the first text: a screen
 * reader does not read a live region that comes with its text already in it.
 */
export function announcer() {
    ensureStyles();
    let region = document.querySelector('.mp-announce');
    if (!region) {
        region = document.createElement('div');
        region.className = 'mp-author-note mp-announce';
        region.setAttribute('role', 'status');
        document.body.append(region);
    }
    return region;
}

/**
 * Tells a screen reader a short text. A field that is inert has no description that a screen reader
 * reads, so a lock (locks.js) tells it here. A new region gets its text a moment later.
 */
export function announce(text) {
    const fresh = !document.querySelector('.mp-announce');
    const region = announcer();
    if (fresh) setTimeout(() => (region.textContent = text), 100);
    else region.textContent = text;
}

/**
 * Shows a short message above the presence bar. With `href`, the message has a link. Each message has a
 * close button. A sticky message stays until the user closes it or the page changes to another room
 * (clearNotices); the others go after 8 s, but not while the pointer or the focus is on them. `room` is
 * the room that the message is about. A message does not belong to a session: it can stay after the
 * session ends.
 *
 * At most one sticky message and one other message show at the same time, the newest first. A message
 * replaces the old message of its kind; a sticky message also replaces the other one. A message that
 * is not sticky never removes a sticky one.
 */
export function showNotice(text, { href = null, linkText = null, sticky = false, room = null } = {}) {
    ensureStyles();
    const fresh = !document.querySelector('.mp-notices');
    const list = noticeList();
    for (const old of [...list.querySelectorAll('.mp-notice')]) {
        if (sticky || old.dataset.sticky === undefined) old.remove();
    }
    const notice = document.createElement('div');
    notice.className = 'mp-notice';
    if (sticky) notice.dataset.sticky = '';
    if (room !== null) notice.dataset.room = String(room);
    notice.append(text);
    // Only http(s) links: never a `javascript:` URL.
    if (href && /^https?:\/\//i.test(href)) {
        const link = document.createElement('a');
        link.href = href;
        link.textContent = linkText ?? href;
        notice.append(link);
    }
    // The sign of the button comes from the CSS, so the message's text stays the message.
    const close = labelled(document.createElement('button'), t('Close the message'));
    close.type = 'button';
    close.className = 'mp-notice__close';
    close.addEventListener('click', () => notice.remove());
    notice.append(close);
    // A screen reader reads what comes into a live region that is there already: a new list gets the
    // message a moment later.
    if (fresh) setTimeout(() => list.prepend(notice), 100);
    else list.prepend(notice);
    if (!sticky) removeLater(notice);
    return notice;
}

/** Removes a message after NOTICE_TIME. The time starts again when the pointer and the focus left it. */
function removeLater(notice) {
    let timer = null;
    const held = new Set();
    const wait = () => (timer = setTimeout(() => notice.remove(), NOTICE_TIME));
    const hold = (start, end) => {
        notice.addEventListener(start, () => {
            held.add(start);
            clearTimeout(timer);
        });
        notice.addEventListener(end, () => {
            held.delete(start);
            clearTimeout(timer);
            if (!held.size) wait();
        });
    };
    hold('pointerenter', 'pointerleave');
    hold('focusin', 'focusout');
    wait();
}

/** Removes the messages about rooms other than `room` (null: every message about a room). */
export function clearNotices(room) {
    for (const notice of [...document.querySelectorAll('.mp-notice[data-room]')]) {
        if (notice.dataset.room !== String(room)) notice.remove();
    }
}

/**
 * The box at the bottom right that holds the messages. It is the live region of the messages: a screen
 * reader reads each new one, and not the others again.
 */
function noticeList() {
    let list = document.querySelector('.mp-notices');
    if (!list) {
        list = document.createElement('div');
        list.className = 'mp-notices';
        list.setAttribute('role', 'status');
        list.setAttribute('aria-atomic', 'false');
        document.body.append(list);
    }
    return list;
}

function ensureStyles() {
    if (document.getElementById('mp-styles')) return;
    const style = document.createElement('style');
    style.id = 'mp-styles';
    style.textContent = STYLES;
    document.head.append(style);
}

/**
 * Shows or hides other people's carets, their name tags and their selections, in CKEditor and in text
 * fields. The presence bar and the field rings stay.
 */
export function showCarets(shown) {
    document.documentElement.toggleAttribute('data-mp-carets-hidden', !shown);
}

/** Tells if an element is part of the presence bar or the follow indicator. */
export const inPresenceUi = (el) => Boolean(el?.closest?.('.mp-bar, .mp-follow'));

/**
 * Shows "You follow {name}" with a stop button at the top of the page, and tells a screen reader.
 * Returns a function that removes it.
 */
function showFollowing(member, onStop) {
    const box = document.createElement('div');
    box.className = 'mp-follow';
    box.style.borderColor = colorOf(member.id);
    const text = document.createElement('span');
    text.className = 'mp-follow__text';
    const said = t('You follow {name}', { name: member.name ?? t('Someone') });
    text.textContent = said;
    const stop = document.createElement('button');
    stop.type = 'button';
    stop.className = 'mp-follow__stop';
    stop.textContent = t('Stop following');
    stop.addEventListener('click', onStop);
    box.append(text, stop);
    document.body.append(box);
    announce(said);
    return () => {
        box.remove();
        // A live region tells a text only when it changes: the same member again must be a new text.
        const region = announcer();
        if (region.textContent === said) region.textContent = '';
    };
}

/**
 * The presence bar of a session. `options` are the entries of the bar's menu: a checkbox (a user
 * preference) { label, checked, onChange(checked) }, or a button (a moderator action)
 * { label, onClick() }. A checkbox with `legend()` (the users [{ id, name }]) shows them with their
 * colors while it is checked. Without options, the bar has no menu. The avatars of the others are buttons
 * that start follow mode with `onFollow(member)`. With `onRemove(member)` (a moderator), the menu has
 * "Remove {name}" for each other member.
 */
export function createPresenceUi(session, { options = [], onFollow, onRemove = null } = {}) {
    ensureStyles();
    // The live regions are there before their first text, so that a screen reader reads it.
    announcer();
    const notices = noticeList();

    // Only the label is a live region: screen readers announce the state and the names of the others,
    // not the initials of the avatars. The dot and the own avatar only repeat the label for the eye; the
    // avatars of the others are buttons.
    const bar = document.createElement('div');
    bar.className = 'mp-bar';
    bar.setAttribute('role', 'group');
    bar.setAttribute('aria-label', t('Live co-editing'));
    const part = (name, attribute, value) => {
        const span = document.createElement('span');
        span.className = name;
        span.setAttribute(attribute, value);
        return span;
    };
    const label = part('mp-bar__label', 'role', 'status');
    const people = part('mp-bar__people', 'role', 'presentation');
    bar.append(part('mp-bar__dot', 'aria-hidden', 'true'), label, people);
    const menu = options.length || onRemove ? createMenu(bar, options, session.context.userId) : null;
    document.body.append(bar);

    const room = session.context.room;
    let members = [];
    let state = 'connecting';
    // The user ID that this page follows, or null, and the function that removes the indicator.
    let following = null;
    let hideIndicator = null;
    // The other members of the last "Remove {name}" buttons.
    let shownRemovable = '';

    /** Puts the bar, and the notices above it, clear of Craft's footers. */
    function placeBar() {
        const footers = FOOTERS.flatMap((selector) => [...document.querySelectorAll(selector)]).map((el) => el.getBoundingClientRect());
        const bottom = barBottom(bar.getBoundingClientRect(), footers, innerHeight);
        bar.style.bottom = `${bottom}px`;
        notices.style.bottom = `${bottom + NOTICE_RISE}px`;
    }

    function render() {
        const { label: text, tone } = STATES[state] ?? STATES.connecting;
        bar.dataset.tone = tone;
        const others = members.filter((m) => String(m.id) !== String(session.context.userId));
        // A watcher sees the room and changes nothing: the bar says so.
        const nameOf = (m) => (m.role === 'watch' ? t('{name} (watching)', { name: m.name }) : m.name);
        const meWatching = session.transport?.roleOf(session.context.userId) === 'watch';
        const live = others.length ? t('Live with {names}', { names: others.map(nameOf).join(', ') }) : t('Live. Nobody else is here.');
        const watchNote = meWatching ? ` · ${t('You watch: you cannot change anything.')}` : '';
        // The WebSocket did not connect, and the page uses the HTTP relay: changes take a little longer.
        const slow = session.transport?.fallback() ? ` · ${t('Slower connection')}` : '';
        // The same text again is not written: some screen readers would read the status again.
        const status = state === 'ready' ? live + slow + watchNote : text();
        if (label.textContent !== status) label.textContent = status;
        // The avatars are drawn again: a focused avatar button keeps the focus.
        const focusedId = people.contains(document.activeElement) ? document.activeElement.dataset.member : null;
        people.replaceChildren(
            ...members.map((member) => {
                const self = String(member.id) === String(session.context.userId);
                const avatar = document.createElement(self ? 'span' : 'button');
                avatar.className = 'mp-bar__avatar';
                avatar.style.background = colorOf(member.id);
                avatar.textContent = initials(member.name);
                const name = nameOf(member);
                if (member.role === 'watch') avatar.dataset.watch = '';
                if (self) {
                    avatar.title = t('{name} (you)', { name });
                    avatar.dataset.self = '';
                    avatar.setAttribute('aria-hidden', 'true');
                } else {
                    labelled(avatar, t('Follow {name}', { name }));
                    avatar.type = 'button';
                    avatar.dataset.member = String(member.id);
                    avatar.setAttribute('aria-pressed', String(String(member.id) === following));
                    avatar.addEventListener('click', () => onFollow(member));
                }
                return avatar;
            }),
        );
        if (focusedId !== null) [...people.children].find((el) => el.dataset.member === focusedId)?.focus();
        // The member actions change only with the other members: the same buttons keep their focus.
        const removable = onRemove ? JSON.stringify(others.map((m) => [m.id, m.name])) : '';
        if (removable !== shownRemovable) {
            shownRemovable = removable;
            menu.actions(others.map((member) => ({ label: t('Remove {name}', { name: member.name ?? t('Someone') }), onClick: () => onRemove(member) })));
        }
        menu?.refresh();
        // The names change the width of the bar: it can reach a footer that was beside it.
        placeBar();
    }

    const onMembers = (event) => {
        if (event.detail.room !== room) return;
        members = event.detail.members;
        render();
    };
    const onStatus = (event) => {
        if (event.detail.room !== room) return;
        state = event.detail.state;
        render();
    };
    document.addEventListener('multiplayer:members', onMembers);
    document.addEventListener('multiplayer:status', onStatus);
    // The footers move with the size of the window, and Craft hides its strip in a narrow window.
    window.addEventListener('resize', placeBar);
    render();

    return {
        /** Shows that this page follows a member (null: nobody): the pressed avatar and the indicator. */
        setFollowing(member, onStop) {
            hideIndicator?.();
            hideIndicator = member ? showFollowing(member, onStop) : null;
            following = member ? String(member.id) : null;
            render();
        },
        destroy() {
            hideIndicator?.();
            document.removeEventListener('multiplayer:members', onMembers);
            document.removeEventListener('multiplayer:status', onStatus);
            window.removeEventListener('resize', placeBar);
            menu?.destroy();
            bar.remove();
        },
    };
}

/**
 * The menu of the presence bar: a button that opens a panel of checkboxes and action buttons (a
 * disclosure). A checkbox in a label has its accessible name and state. Escape, a click
 * outside and the focus that goes to an element outside the bar close the panel. The bar is above the
 * notices, so a notice never covers the panel.
 */
function createMenu(bar, options, selfId) {
    const button = labelled(document.createElement('button'), t('Co-editing options'));
    button.type = 'button';
    button.className = 'mp-bar__more';
    button.setAttribute('aria-expanded', 'false');
    const panel = document.createElement('div');
    panel.className = 'mp-bar__menu';
    // One bar at a time: the old session's bar goes before the new one comes.
    panel.id = 'mp-bar-menu';
    panel.hidden = true;
    button.setAttribute('aria-controls', panel.id);
    // The functions that draw the legends again.
    const legends = [];
    const open = (value) => {
        panel.hidden = !value;
        button.setAttribute('aria-expanded', String(value));
        if (value) for (const draw of legends) draw();
    };
    /**
     * The legend of a checkbox: a list of the users with their colors, below the checkbox while it is
     * checked. It is the description of the checkbox, so a screen reader reads the names at the focus.
     */
    const legendOf = (option, box) => {
        const list = document.createElement('ul');
        list.className = 'mp-bar__legend';
        list.id = 'mp-bar-legend';
        list.setAttribute('aria-label', t('Author colors'));
        const draw = () => {
            list.hidden = !box.checked;
            // A hidden list would still be the description.
            if (!box.checked) {
                box.removeAttribute('aria-describedby');
                return;
            }
            box.setAttribute('aria-describedby', list.id);
            list.replaceChildren(
                ...option.legend().map(({ id, name }) => {
                    const item = document.createElement('li');
                    const color = document.createElement('span');
                    color.className = 'mp-bar__swatch';
                    color.setAttribute('aria-hidden', 'true');
                    color.style.background = colorOf(id);
                    const shown = name ?? t('Someone');
                    item.append(color, String(id) === String(selfId) ? t('{name} (you)', { name: shown }) : shown);
                    return item;
                }),
            );
        };
        box.addEventListener('change', draw);
        legends.push(draw);
        draw();
        return list;
    };
    // A button that closes the menu and runs the action.
    const actionOf = (option) => {
        const action = document.createElement('button');
        action.type = 'button';
        action.className = 'mp-bar__action';
        action.textContent = option.label;
        action.addEventListener('click', () => {
            open(false);
            option.onClick();
        });
        return action;
    };
    // The actions for the members (actions()), above the fixed options. They change with the members.
    const memberActions = document.createElement('div');
    panel.append(memberActions);
    for (const option of options) {
        if (option.onClick) {
            panel.append(actionOf(option));
            continue;
        }
        const row = document.createElement('label');
        row.className = 'mp-bar__option';
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = option.checked;
        box.addEventListener('change', () => option.onChange(box.checked));
        row.append(box, option.label);
        panel.append(row);
        if (option.legend) panel.append(legendOf(option, box));
    }
    button.addEventListener('click', () => open(panel.hidden));
    // Escape closes the open menu, and goes no further: a slideout under it stays open. The listener is
    // on the document, before the handlers of the page: Safari does not focus a button on a click, so
    // the focus can be outside the bar while the menu is open.
    const onKey = (event) => {
        if (event.key !== 'Escape' || panel.hidden) return;
        event.preventDefault();
        event.stopPropagation();
        const inBar = bar.contains(document.activeElement);
        open(false);
        // The focus was in the menu, which is hidden now. A focus outside the bar stays where it is.
        if (inBar) button.focus();
    };
    // The menu closes when the focus or a click goes to an element outside the bar. Not when the focus
    // only leaves the bar (a focusout): a press on the text of a checkbox takes the focus off the menu
    // button before the click, and a menu that closed then would not get the click. Safari does not
    // focus a button or a checkbox on a click at all, so there the focus can be outside the bar while
    // the user works in the menu.
    const onElsewhere = (event) => {
        if (!bar.contains(event.target)) open(false);
    };
    document.addEventListener('keydown', onKey, { capture: true });
    document.addEventListener('focusin', onElsewhere);
    document.addEventListener('pointerdown', onElsewhere);
    bar.append(button, panel);
    return {
        /** Replaces the member actions { label, onClick }. */
        actions(list) {
            memberActions.replaceChildren(...list.map(actionOf));
        },
        /** Draws the legends of the open menu again: the members changed. */
        refresh() {
            if (!panel.hidden) for (const draw of legends) draw();
        },
        destroy() {
            document.removeEventListener('keydown', onKey, { capture: true });
            document.removeEventListener('focusin', onElsewhere);
            document.removeEventListener('pointerdown', onElsewhere);
        },
    };
}
