// User preferences of the presence bar menu: choices that stay after a reload. They are in the
// browser's local storage, one key for each user and preference, so two users on one browser keep
// their own choices. Without local storage (a private window that refuses it), the default applies.

const key = (userId, name) => `multiplayer:${name}:${userId ?? 'guest'}`;

/** The stored choice of a user (true or false), or `fallback` when the user made none. */
export function readPreference(userId, name, fallback) {
    try {
        const value = globalThis.localStorage?.getItem(key(userId, name));
        return value === '1' ? true : value === '0' ? false : fallback;
    } catch {
        return fallback;
    }
}

/** Stores a user's choice (true or false). */
export function writePreference(userId, name, value) {
    try {
        globalThis.localStorage?.setItem(key(userId, name), value ? '1' : '0');
    } catch {
        // The choice lasts for this page only.
    }
}

/**
 * A checkbox of the presence bar menu for a user preference: { label, checked, onChange }. It applies
 * the stored choice (else `fallback`, the admin default) at once with `apply(on)`, and stores and applies
 * each change.
 */
export function preferenceOption(userId, { name, label, fallback, apply }) {
    const checked = readPreference(userId, name, fallback);
    apply(checked);
    return {
        label,
        checked,
        onChange(on) {
            writePreference(userId, name, on);
            apply(on);
        },
    };
}
