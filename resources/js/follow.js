// Follow mode: a click on a member's avatar in the presence bar shows that member's place on
// this page, and keeps it in view while the member moves between fields, tabs and slideouts. The
// place comes from the member's awareness state (the focused field, its scope, the caret).
//
// Follow mode stops on the user's own input (a key, a click, a wheel or touch scroll), on Escape, with
// the stop button, and when the followed member leaves the room.

import { splitKey } from './policy.js';
import { boxOf, PAGE_SCOPE, viewOf } from './renderers.js';

// Local input that ends follow mode. Scroll events are not in the list: the page's own scroll to the
// member fires them too. A user scrolls with the wheel, a touch, or a key.
const INPUT = ['keydown', 'pointerdown', 'wheel', 'touchmove'];

/**
 * The place of an awareness state (`s` of awareness.js): { scope, editor } for a CKEditor field (its
 * field key, with the scope prefix in a slideout), { scope, key } for another field (the JSON of its
 * control path), or null when the member is in no field.
 */
export function placeOf(s) {
    if (s?.f) return { scope: splitKey(s.f).scope || PAGE_SCOPE.id, editor: s.f };
    if (s?.p) return { scope: s.sc ?? PAGE_SCOPE.id, key: s.p };
    return null;
}

/**
 * The state of a user among the remote states (clientId → state) that follow mode uses: a user can
 * have more than one tab. A state in a field wins, then a visible tab, then the tab that changed last:
 * `changed` maps a client ID to a number that grows with each change of its state.
 * Returns { clientId, state } or null.
 */
export function stateOfUser(remote, userId, changed = new Map()) {
    let best = null;
    for (const [clientId, state] of remote) {
        if (String(state.user?.id) !== String(userId)) continue;
        const rank = (state.s ? 2 : 0) + (state.hidden ? 0 : 1);
        const when = changed.get(clientId) ?? 0;
        if (!best || rank > best.rank || (rank === best.rank && when >= best.when)) best = { clientId, state, rank, when };
    }
    return best && { clientId: best.clientId, state: best.state };
}

/**
 * The follow controller of a session.
 *
 *   awareness   addRenderer(fn) / removeRenderer(fn): fn(remote) runs on each change of the states
 *   transport   listen('leaving', fn): fn(member) runs when a user left the room with all their tabs
 *   go(place, clientId, moved)   shows the place on the page; `moved` is true while the place is new.
 *               It returns true when it showed the place: until then, the place stays new, so that a
 *               slideout, a tab or a card that comes later still opens.
 *   onChange(member | null, reason, was)   follow mode started (reason null), or stopped: 'input',
 *               'stop' (Escape, the stop button, a second click), 'left' (the member left), 'end' (the
 *               session ended), 'switch' (the user follows another member now)
 *   ignore(target)   true for input that does not stop follow mode (the presence bar, the indicator)
 *   doc         the page's document (a fake in the unit tests)
 *
 * Returns { start(member), toggle(member), stop(reason), following() }.
 */
export function createFollow({ awareness, transport, go, onChange, ignore = () => false, doc = document }) {
    let followed = null;
    let lastPlace = null;
    // Which tab of the followed user changed last: awareness replaces a client's state object on each
    // message. client ID → [state, change number].
    const seen = new Map();
    let changes = 0;

    const render = (remote) => {
        if (!followed) return;
        for (const [clientId, state] of remote) if (seen.get(clientId)?.[0] !== state) seen.set(clientId, [state, ++changes]);
        const order = new Map([...seen].map(([clientId, [, n]]) => [clientId, n]));
        const found = stateOfUser(remote, followed.id, order);
        const place = placeOf(found?.state.s);
        if (!place) return;
        const key = JSON.stringify(place);
        if (go(place, found.clientId, key !== lastPlace)) lastPlace = key;
    };
    const onInput = (event) => {
        if (!followed || event.key === 'Escape' || ignore(event.target)) return;
        stop('input');
    };
    // Escape ends follow mode, and only that: a slideout that follow mode opened stays open.
    const onEscape = (event) => {
        if (!followed || event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        stop('stop');
    };
    transport.listen('leaving', (member) => {
        if (followed && String(member.id) === followed.id) stop('left');
    });

    function start(member) {
        if (followed) stop('switch');
        followed = { id: String(member.id), name: member.name };
        lastPlace = null;
        seen.clear();
        for (const type of INPUT) doc.addEventListener(type, onInput, { capture: true, passive: true });
        doc.addEventListener('keydown', onEscape, { capture: true });
        awareness.addRenderer(render);
        onChange(followed, null);
    }

    function stop(reason = 'stop') {
        if (!followed) return;
        const was = followed;
        followed = null;
        for (const type of INPUT) doc.removeEventListener(type, onInput, { capture: true });
        doc.removeEventListener('keydown', onEscape, { capture: true });
        awareness.removeRenderer(render);
        // The user's own click or key in a slideout must keep its focus.
        endFocusGuard();
        onChange(null, reason, was);
    }

    /** Follows the member, or stops when this page follows them already (a second click on the avatar). */
    function toggle(member) {
        if (followed && followed.id === String(member.id)) stop('stop');
        else start(member);
    }

    return { start, toggle, stop, following: () => followed };
}

/** Tells if an element is at least partly in view: in the window and in the box that scrolls it. */
function inView(el) {
    const rect = el.getBoundingClientRect();
    const view = viewOf(el);
    return rect.height > 0 && rect.bottom > Math.max(0, view.top) && rect.top < Math.min(innerHeight, view.bottom);
}

/** Opens the closed tab that holds an element: Craft's field layout tabs (role "tab" and "tabpanel"). */
export function revealTab(el) {
    const panel = el.closest('[role="tabpanel"]');
    if (!panel || panel.checkVisibility?.() !== false) return;
    document.querySelector(`[role="tab"][aria-controls="${CSS.escape(panel.id)}"]`)?.click();
}

/**
 * Shows a followed member's place on the page: it opens the slideout and the tab, and scrolls to the
 * member's caret, or to the field when the caret is not drawn. When the place did not change (`moved`
 * false), it scrolls only when the caret or the field left the view.
 *
 *   scopeOf(id)       the open scope of a scope ID ('page', 'element:{id}'), or undefined
 *   editableOf(key)   the bound CKEditor editable of a field key, or undefined
 *   cardOf(id)        the card on the page of a nested element, or null
 */
export function showPlace(place, clientId, moved, { scopeOf, editableOf, cardOf }) {
    const scope = scopeOf(place.scope);
    if (!scope) {
        openSlideout(place.scope, cardOf);
        return false;
    }
    const field = place.editor ? editableOf(place.editor) : boxOf(scope, place.key);
    if (!field) return false;
    if (moved) revealTab(field);
    const caret = document.querySelector(`.mp-caret[data-client="${CSS.escape(String(clientId))}"]`);
    const target = caret?.checkVisibility() ? caret : field;
    if (moved || !inView(target)) target.scrollIntoView({ block: 'center' });
    // A field in a tab that is still closed (Craft draws a tab late) is not shown yet.
    return field.checkVisibility?.() !== false;
}

// The slideout that follow mode opened last, and when: the card gets one double click, not one each frame.
let opening = { scope: null, at: 0 };
const OPEN_WAIT = 3000;

// Ends the guard that drops the focus in a slideout that follow mode opens, or null.
let endGuard = null;

/** Lets the focus into slideouts again (the end of follow mode, or of the wait for the slideout). */
function endFocusGuard() {
    endGuard?.();
    endGuard = null;
}

/**
 * Opens a slideout as a double click on its card does. The focus that Craft then moves into the
 * slideout is not the user's: it would show this user in a field that they never touched. So the
 * page drops each focus in a slideout until follow mode ends, at most for OPEN_WAIT.
 */
function openSlideout(scopeId, cardOf) {
    if (opening.scope === scopeId && Date.now() - opening.at < OPEN_WAIT) return;
    const card = cardOf(scopeId.slice('element:'.length));
    if (!card) return;
    opening = { scope: scopeId, at: Date.now() };
    const onFocus = (event) => {
        if (!event.target?.closest?.('.slideout-panel')) return;
        event.stopImmediatePropagation();
        event.target.blur?.();
    };
    endFocusGuard();
    window.addEventListener('focusin', onFocus, { capture: true });
    const timer = setTimeout(endFocusGuard, OPEN_WAIT);
    endGuard = () => {
        clearTimeout(timer);
        window.removeEventListener('focusin', onFocus, { capture: true });
    };
    revealTab(card);
    card.scrollIntoView({ block: 'center' });
    card.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
}
