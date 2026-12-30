// The color and the initials of a user, for the presence bar, the carets and the entry index. A module
// of its own, without Yjs: the entry index script (cp-index.js) uses it too.

// Name tags and avatars put white text on these colors: each has a contrast of 4.5:1 or more against
// white (WCAG AA, tests/unit/palette.test.mjs). Red, blue, green, orange, violet, pink, teal, olive.
const PALETTE = ['#d1242f', '#1971c2', '#2f7d32', '#c2410c', '#7950f2', '#c2255c', '#0b7285', '#5c7f0d'];

/** The color of a user. All tabs of a user have the same color. */
export const colorOf = (userId) => PALETTE[Math.abs(Number(userId) || 0) % PALETTE.length];

/** The initials of a name: the first letters of its first two words, or "?". A letter is one code point: an emoji stays whole. */
export const initials = (name) =>
    String(name ?? '?')
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 2)
        .map((part) => String.fromCodePoint(part.codePointAt(0)).toUpperCase())
        .join('') || '?';
