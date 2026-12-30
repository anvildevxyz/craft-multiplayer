// Node has no CSS.escape(): renderers.js (boxOf) needs it. This one escapes each character that is not
// a letter, a digit, "-" or "_", as the browser's does for the characters that end a quoted text or a
// selector. Import this file for its effect.
//
// The file name does not end in .test.mjs: it is a helper, not a test.

globalThis.CSS ??= { escape: (text) => String(text).replace(/[^\w-]/g, (char) => `\\${char}`) };
