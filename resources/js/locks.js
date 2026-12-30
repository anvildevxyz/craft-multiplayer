// FieldLocks: soft locks on value fields. A member who focuses a value field (a dropdown, radio
// buttons, checkboxes, a lightswitch, a date, a picker: any control that is not text) holds a soft lock
// on it. The other members see "{name} is editing" on the field, and it is read-only for them, until
// the holder leaves the field, makes no input for the idle time, or leaves the room. Text fields (Title,
// Plain Text, CKEditor) never lock: their content merges character by character.
//
// The locks of a client go in its awareness state: `lk: [{ k, sc, kind, since }]` (awareness.js), with
// the control key, its scope, the kind of lock and its start time. A soft lock counts only while the
// holder's focus (`s`) is on the control. A page does not take a lock that another member holds. When
// two members lock the same field at the same time, the oldest lock holds (the lowest `since`, then the
// lowest Yjs client ID), and every screen agrees. Each page enforces the locks for its own
// user only: a lock is a courtesy, not a security rule (the UpdateGuard does not check it).
//
// Claims: with the `claims` setting on, a member can keep a value field ("Keep for me"). A
// claim is a lock of the kind `claim` with an end time (`until`): it does not need the focus. It ends
// when the member releases it, leaves the room, or at its maximum time. A claim wins over a soft lock.
//
// A moderator ends another member's claim through the server message `claim-ended` (user, key,
// scope), which members cannot fake. Every page then ignores that claim, also while the holder's
// awareness still has it, and the holder's page releases it. A claim that starts after the end counts.

import { placeOf } from './follow.js';
import { t } from './i18n.js';
import { announce, announcer } from './presence-ui.js';
import { boxOf, fieldOf, labelOf, setReadOnly } from './renderers.js';

const SOFT = 'soft';
const CLAIM = 'claim';
// Other pages ignore a claim this long after its end time: the holder's hidden tab can run its timer
// late, and the clocks of two computers are not the same.
export const CLAIM_GRACE = 60_000;
// The longest maximum time of a claim that the settings allow (24 hours).
const LONGEST_CLAIM = 86_400_000;
// A claim ends when its control is away from the form for this time. Craft draws a field again in less.
const GONE_WAIT = 2000;
// A moderator's "End claim" control is enabled again after this time when no `claim-ended` came.
const END_RETRY = 5000;

/**
 * The claims that a moderator ended, for one session: end() records the server message
 * `claim-ended`, and endOf(userId, scopeId, key) gives { since, by } or null. `since` is the start of
 * the ended claim in the holder's clock: every page drops the holder's claims that started at or
 * before it (endedBefore). An entry is forgotten after the longest claim could have run.
 */
export function createEndedClaims({ keep = LONGEST_CLAIM + CLAIM_GRACE } = {}) {
    const ends = new Map();
    const id = (userId, scopeId, key) => `${userId}|${scopeId}|${key}`;
    return {
        end({ userId, sc, k, since, by = null }, now = Date.now()) {
            for (const [entry, end] of ends) if (now - end.at > keep) ends.delete(entry);
            const previous = ends.get(id(userId, sc, k));
            ends.set(id(userId, sc, k), { since: Math.max(Number(since) || 0, previous?.since ?? 0), by, at: now });
        },
        endOf: (userId, scopeId, key) => ends.get(id(userId, scopeId, key)) ?? null,
    };
}

/** True when a claim (`since`: the holder's clock) started at or before the claim that a moderator ended. */
const endedBefore = (end, since) => end != null && since <= end.since;

/** Which of two holders keeps the field: a claim before a soft lock, then the older lock, then the lower client ID. */
const before = (a, b) => (a.kind === b.kind ? a.since < b.since || (a.since === b.since && a.clientId < b.clientId) : a.kind === CLAIM);

/** Only value controls lock (renderers.js gives the kind). */
export const canLock = (kind) => kind === 'value';

/**
 * Tells if a remote claim has times that an honest page writes: whole numbers, a length of at most
 * `max` ms, and a start that is not in the future of this page's clock (`offset`: awareness.js `ts`).
 * Without this check, a changed client could keep a field without an end.
 */
function validClaim(lock, offset, now, max) {
    if (!Number.isSafeInteger(lock.until)) return false;
    const length = lock.until - lock.since;
    return length > 0 && length <= max && lock.since + offset <= now + CLAIM_GRACE;
}

/**
 * The holder of each locked control of a scope: control key → { clientId, user, kind, since, shownSince }.
 * `states` are awareness states as [clientId, { user, s, lk }] pairs, this client's own included. A
 * state that ended (the member left, or their state expired) is not in `states`: its locks ended with
 * it. `kinds` are the kinds of lock that count (the settings of this page). `ended`: the claims that a
 * moderator ended (createEndedClaims). `maxClaim`: the maximum time of a claim in the settings
 * of this page (ms).
 */
export function holdersOf(states, scopeId, { kinds = [SOFT, CLAIM], now = Date.now(), ended = null, maxClaim = LONGEST_CLAIM } = {}) {
    const holders = new Map();
    for (const [clientId, state] of states) {
        // The difference between this page's clock and the holder's (awareness.js `ts`).
        const offset = Number(state?.offset) || 0;
        for (const lock of state?.lk ?? []) {
            if (lock?.sc !== scopeId || typeof lock.k !== 'string' || !kinds.includes(lock.kind)) continue;
            // `since` (the holder's clock) decides a tie on every screen the same way. The server takes
            // it only as a whole number from 0, when a moderator ends the claim.
            const { since } = lock;
            if (!Number.isSafeInteger(since) || since < 0) continue;
            if (lock.kind === SOFT) {
                // A soft lock is on the focused control only.
                const place = placeOf(state.s);
                if (place?.scope !== scopeId || place.key !== lock.k) continue;
            } else if (!validClaim(lock, offset, now, maxClaim) || lock.until + offset + CLAIM_GRACE <= now) {
                // Also a claim after its end time, in this page's clock.
                continue;
            }
            // A claim that a moderator ended: it started before the end.
            if (lock.kind === CLAIM && state.user?.id != null && endedBefore(ended?.endOf(state.user.id, scopeId, lock.k), since)) continue;
            // `shownSince` is the start in this page's clock.
            const holder = { clientId, user: state.user ?? null, kind: lock.kind, since, shownSince: since + offset };
            const held = holders.get(lock.k);
            if (!held || before(holder, held)) holders.set(lock.k, holder);
        }
    }
    return holders;
}

/**
 * The controls of a scope that are locked for this client: the value controls that another client
 * holds. `kindOf(key)` gives the kind of a control on this page (null when the page does not have it).
 */
export function lockedFor(me, states, scopeId, kindOf, options = {}) {
    const locked = new Map();
    for (const [key, holder] of holdersOf(states, scopeId, options)) {
        if (holder.clientId !== me && canLock(kindOf(key))) locked.set(key, holder);
    }
    return locked;
}

/**
 * The soft lock of this client. hold(key, idle) when the user focuses a value control, touch() on input
 * in it, release() when the user leaves it. After `idle` ms without hold() or touch(), the lock ends and
 * onEnd() runs (`idle` 0: no idle end). hold() keeps the same lock (and `since`) while the key stays.
 */
export function createLocalLock({ scope, onEnd, now = () => Date.now() }) {
    let lock = null;
    let idle = 0;
    let timer = null;
    const restart = () => {
        clearTimeout(timer);
        timer = null;
        if (!lock || idle <= 0) return;
        timer = setTimeout(() => {
            timer = null;
            lock = null;
            onEnd();
        }, idle);
    };
    return {
        hold(key, idleMs = 0) {
            if (lock?.k !== key) lock = { k: key, sc: scope, kind: SOFT, since: now() };
            idle = idleMs;
            restart();
            return lock;
        },
        touch() {
            if (lock) restart();
        },
        release() {
            clearTimeout(timer);
            timer = null;
            lock = null;
        },
        current: () => lock,
    };
}

/**
 * The claims of this client in a scope: claim(key, max) keeps a field for `max` ms, release(key) ends
 * the claim. At the maximum time, the claim ends and onEnd() runs.
 */
export function createLocalClaims({ scope, onEnd, now = () => Date.now() }) {
    const claims = new Map();
    const release = (key) => {
        clearTimeout(claims.get(key)?.timer);
        claims.delete(key);
    };
    return {
        claim(key, max) {
            release(key);
            const since = now();
            const timer = setTimeout(() => {
                claims.delete(key);
                onEnd(key);
            }, max);
            claims.set(key, { lock: { k: key, sc: scope, kind: CLAIM, since, until: since + max }, timer });
        },
        release,
        releaseAll() {
            for (const key of [...claims.keys()]) release(key);
        },
        has: (key) => claims.has(key),
        list: () => [...claims.values()].map(({ lock }) => lock),
    };
}

/** A time of day for a claim's start, for example "14:05". */
const timeOf = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/**
 * The locks of a form scope (fields.js ctx): this client's soft lock and claims, the read-only state of
 * the controls that other members hold, and the claim controls. formPresence() calls focus(), blur(),
 * activity() and apply().
 */
export function scopeLocks(ctx) {
    const { scope, controls, awareness } = ctx;
    /** The soft lock settings of the session ({ idle } in ms), or null when soft locks are off. */
    const softSettings = () => ctx.session.softLocks();
    /** The claim settings of the session ({ max } in ms), or null when claims are off. */
    const claimSettings = () => ctx.session.claims();
    const kindsOn = (soft = softSettings(), claiming = claimSettings()) => [...(soft ? [SOFT] : []), ...(claiming ? [CLAIM] : [])];
    const own = createLocalLock({ scope: scope.id, onEnd: () => publish() });
    const claims = createLocalClaims({ scope: scope.id, onEnd: () => changed() });
    // The controls that this page made read-only for a lock of another member: key → { box, label, kind }.
    const held = new Map();
    // The claim control of each value control: key → { key, control, el, state, label } (el: null without
    // a craft-field).
    const claimControls = new Map();
    let drawn = null;
    // The claims whose control left the form (a condition of the field layout hides the field), and the
    // timer that ends each one: key → timer.
    const gone = new Map();
    /** Is a claim control still the one of its control? A scan makes new control objects. */
    const isFresh = (entry) => (entry.el ? entry.el.isConnected : controls.get(entry.key) === entry.control);

    const ownLocks = () => [...(own.current() ? [own.current()] : []), ...claims.list()];
    const publish = () => awareness.setLocks(scope.id, ownLocks());
    /** This client's locks changed: tell the room, and draw the page again. */
    function changed() {
        publish();
        awareness.render();
    }
    const kindOf = (key) => controls.get(key)?.kind ?? null;
    /** Ends the claims whose control stays away from the form: the user has no "Release" control for them. */
    function watchGone() {
        for (const { k } of claims.list()) {
            if (controls.has(k)) {
                clearTimeout(gone.get(k));
                gone.delete(k);
            } else if (!gone.has(k)) {
                gone.set(k, setTimeout(() => {
                    gone.delete(k);
                    if (controls.has(k) || !claims.has(k)) return;
                    claims.release(k);
                    changed();
                }, GONE_WAIT));
            }
        }
    }
    /** The claims that a moderator ended (createEndedClaims). */
    const ended = ctx.session.endedClaims;
    /** Can this user end the claim of a holder? A moderator, and a claim of a known user. */
    const mayEnd = (holder) => holder?.kind === CLAIM && holder.user?.id != null && ctx.session.moderates();
    const labelFor = (key, box = boxOf(scope, key)) => labelOf(box, controls.get(key)?.path ?? [key]);
    const remoteLocked = () => lockedFor(ctx.doc.clientID, awareness.remote(), scope.id, kindOf, { kinds: kindsOn(), ended, maxClaim: claimSettings()?.max });
    /**
     * A value control that this user may change and nobody else holds: also a lock that this page did
     * not draw yet (its render waits for the next frame).
     */
    const mayLock = (key) => canLock(kindOf(key)) && ctx.mayWrite(key) && !held.has(key) && !remoteLocked().has(key);
    // The live region is there before the first lock, so that a screen reader reads its first text.
    if (softSettings() || claimSettings()) announcer();
    function take(key, on) {
        if (on && mayLock(key)) own.hold(key, on.idle);
        else own.release();
        publish();
    }

    /** Keeps a field for this user, or releases it (the claim control). */
    function toggleClaim(key) {
        const on = claimSettings();
        if (claims.has(key)) claims.release(key);
        else if (on && mayLock(key)) claims.claim(key, on.max);
        else return;
        changed();
    }

    /** Shows the claim control of each value control, in the actions slot of its craft-field. */
    function drawClaimControls(locked) {
        const on = claimSettings() !== null;
        for (const [key, entry] of claimControls) {
            // A scan makes new control objects: a control without a craft-field is tried again then.
            if (on && controls.has(key) && ctx.mayWrite(key) && isFresh(entry)) continue;
            entry.el?.remove();
            claimControls.delete(key);
        }
        if (!on) return;
        for (const [key, control] of controls) {
            if (!canLock(control.kind) || !ctx.mayWrite(key)) continue;
            let entry = claimControls.get(key);
            if (!entry) {
                const box = boxOf(scope, key);
                // Only a control with its own field box: not a part of an outer field (a Content Block).
                const field = fieldOf(box);
                entry = { key, control, el: null, state: null, label: labelOf(box, control.path) };
                if (field) {
                    entry.el = document.createElement('button');
                    entry.el.type = 'button';
                    entry.el.slot = 'actions';
                    entry.el.addEventListener('click', () => (mayEnd(entry.holder) ? endClaim(entry) : toggleClaim(key)));
                    field.append(entry.el);
                }
                claimControls.set(key, entry);
            }
            if (!entry.el) continue;
            const holder = locked.get(key);
            const state = holder ? `held:${holder.kind}:${holder.user?.name}:${holder.since}` : claims.has(key) ? 'mine' : 'free';
            if (state === entry.state) continue;
            entry.state = state;
            entry.holder = holder ?? null;
            drawClaimControl(entry, holder);
        }
    }

    /** A moderator ends another member's claim: the server tells every page. */
    async function endClaim(entry) {
        const holder = entry.holder;
        entry.el.disabled = true;
        const done = await ctx.session.endClaim(holder.user.id, scope.id, entry.key, holder.since);
        // On failure the control can try again at once. On success the server message draws it again;
        // when that message does not come, the control can try again after a short time.
        const again = () => {
            if (entry.holder === holder && entry.el.isConnected) entry.el.disabled = false;
        };
        if (done) setTimeout(again, END_RETRY);
        else again();
    }

    function drawClaimControl(entry, holder) {
        const button = entry.el;
        const field = entry.label;
        if (holder?.kind === CLAIM) {
            // Another member keeps the field: the control shows who and since when. A moderator can end
            // the claim with it.
            const name = holder.user?.name ?? t('Someone');
            const text = t('Kept by {name} since {time}', { name, time: timeOf(holder.shownSince) });
            const moderator = mayEnd(holder);
            button.className = moderator ? 'mp-claim mp-claim--held mp-claim--end' : 'mp-claim mp-claim--held';
            button.disabled = !moderator;
            button.textContent = moderator ? `${text} · ${t('End claim')}` : text;
            button.setAttribute('aria-label', moderator ? t('End the claim of {name} on {field}', { name, field }) : `${field}: ${text}`);
        } else if (claims.has(entry.key)) {
            button.className = 'mp-claim mp-claim--mine';
            button.disabled = false;
            button.textContent = t('Release');
            button.setAttribute('aria-label', t('Release {field}', { field }));
        } else {
            button.className = 'mp-claim mp-claim--free';
            // A field that another member edits (a soft lock) cannot be kept now.
            button.disabled = Boolean(holder);
            button.textContent = t('Keep for me');
            button.setAttribute('aria-label', t('Keep {field} for me', { field }));
        }
    }

    /** Releases the locks of this client that do not hold any more. `locked`: the locks of the others. */
    function dropOwn(locked, soft, claiming) {
        // Soft locks are off, or two members locked the field at the same time and the other lock won (`before`).
        const mine = own.current();
        const lostSoft = mine !== null && (!soft || locked.has(mine.k));
        if (lostSoft) own.release();
        // A claim ends when claims are off, another member won, this user may not change the field any
        // more, or a moderator ended it (a notice tells the user).
        const myId = ctx.session.context.userId;
        const lost = claims.list().filter((lock) => {
            if (!claiming || locked.has(lock.k) || !ctx.mayWrite(lock.k) || (controls.has(lock.k) && !canLock(kindOf(lock.k)))) return true;
            const end = myId == null ? null : ended.endOf(myId, scope.id, lock.k);
            if (!endedBefore(end, lock.since)) return false;
            const field = claimControls.get(lock.k)?.label ?? labelFor(lock.k);
            ctx.session.notify(t('{name} ended your claim on {field}.', { name: end.by?.name ?? t('Someone'), field }));
            return true;
        });
        for (const lock of lost) claims.release(lock.k);
        if (lostSoft || lost.length) publish();
        watchGone();
    }

    /** Makes the controls that other members hold read-only, and the others editable again; tells a screen reader. */
    function syncHeld(locked) {
        const messages = [];
        // Held controls whose box Craft drew again: the lock goes on the new box, without a new message.
        const redrawn = new Set();
        for (const [key, entry] of held) {
            if (locked.has(key) && entry.box.isConnected) continue;
            setReadOnly(entry.box, 'lock', false);
            held.delete(key);
            if (locked.has(key)) redrawn.add(key);
            else messages.push(t('{field} is free again.', { field: entry.label }));
        }
        const tell = (holder, field) => {
            const name = holder.user?.name ?? t('Someone');
            messages.push(holder.kind === CLAIM
                ? t('{name} keeps {field} since {time}. The field is read-only for you.', { name, field, time: timeOf(holder.shownSince) })
                : t('{name} is editing {field}. The field is read-only for you.', { name, field }));
        };
        for (const [key, holder] of locked) {
            const entry = held.get(key);
            // A soft lock that became a claim: the live region tells the claim.
            if (entry) {
                if (entry.kind !== holder.kind && holder.kind === CLAIM) tell(holder, entry.label);
                entry.kind = holder.kind;
                continue;
            }
            // A protected control is read-only already; a new box of a held control gets the lock again.
            if (!ctx.mayWrite(key)) continue;
            const box = boxOf(scope, key);
            if (!box) continue;
            if (box.contains(document.activeElement)) document.activeElement.blur();
            setReadOnly(box, 'lock', true);
            const label = labelFor(key, box);
            if (!redrawn.has(key)) tell(holder, label);
            held.set(key, { box, label, kind: holder.kind });
        }
        if (messages.length) announce(messages.join(' '));
    }

    /**
     * Draws the claim controls after a change of the locks, the claims, the settings or the controls (a
     * scan): a scroll frame changes none of them.
     */
    function syncClaimControls(locked, claiming) {
        const signature = `${Boolean(claiming)}|${controls.size}|${[...locked].map(([k, h]) => `${k}:${h.clientId}:${h.kind}`).join()}|${claims.list().map((lock) => lock.k).join()}`;
        // A scan makes new control objects, and a control without a field box then may have one.
        const stale = [...claimControls.values()].some((entry) => !isFresh(entry));
        if (signature === drawn && !stale) return;
        drawn = signature;
        drawClaimControls(locked);
    }

    return {
        /** Does this client hold a soft lock in the scope? */
        holds: () => own.current() !== null,
        /** The user focuses a control. */
        focus: (key) => take(key, softSettings()),
        /** The user leaves the scope's controls. */
        blur() {
            own.release();
            publish();
        },
        /** Input in a control: it keeps the lock; after the idle end, it takes the lock again. */
        activity(key) {
            if (own.current()?.k === key) own.touch();
            else take(key, softSettings());
        },
        /**
         * Makes the value controls that other members hold read-only, and the others editable again.
         * `remote` is the awareness's remote states; `focus` is this client's focus state. Returns the
         * locks on this page: key → holder.
         */
        apply(remote, focus) {
            const me = ctx.doc.clientID;
            const soft = softSettings();
            const claiming = claimSettings();
            const kinds = kindsOn(soft, claiming);
            // This client's own locks count too: the older lock holds. A kind that is off counts for nobody.
            const mine = ownLocks();
            const states = mine.length ? [...remote, [me, { user: null, s: focus, lk: mine }]] : remote;
            const locked = kinds.length ? lockedFor(me, states, scope.id, kindOf, { kinds, ended, maxClaim: claiming?.max }) : new Map();
            dropOwn(locked, soft, claiming);
            syncHeld(locked);
            syncClaimControls(locked, claiming);
            return locked;
        },
        destroy() {
            own.release();
            claims.releaseAll();
            for (const timer of gone.values()) clearTimeout(timer);
            gone.clear();
            // A closed slideout: its locks end for the other members too.
            awareness.setLocks(scope.id, []);
            for (const { box } of held.values()) setReadOnly(box, 'lock', false);
            held.clear();
            for (const { el } of claimControls.values()) el?.remove();
            claimControls.clear();
        },
    };
}
