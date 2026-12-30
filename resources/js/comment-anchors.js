// Comment anchors: a text-quote selector for a comment on selected text. The same rules as
// src/Comments/CommentAnchors.php, which checks the stored text.
//
// An anchor: { quote, prefix, suffix }, the quoted text and up to CONTEXT characters before and after
// it. A field's text: the text of each block that is not empty, joined by "\n" (editorText()).

export const CONTEXT = 32;
export const MAX_QUOTE = 1000;
// The text between the context must be at least this like the quote (0 to 1).
const MIN_SIMILARITY = 0.5;
// The part of the context that findAnchor() looks for when the quote changed.
const NEAR = 16;
// An exact quote shorter than NEAR needs this many characters of its context around it (or all of its
// context, when the anchor has less).
const SHORT_CONTEXT = 4;
// The most places after the prefix that findAnchor() compares with the quote.
const MAX_PLACES = 20;

// The most steps of the edit distances of one search (the cells of their tables). A long quote in a
// text that has its context many times stops here: a search costs a few milliseconds at most.
export const MAX_WORK = 4_000_000;

// A context does not start with the second half of a surrogate pair or end with the first half: the
// server could not read the JSON of a lone half.
const isLow = (text, at) => /[\udc00-\udfff]/.test(text[at] ?? '');
const isHigh = (text, at) => /[\ud800-\udbff]/.test(text[at] ?? '');

/** The anchor of the text from..to of a field's text. */
export function anchorOf(text, from, to) {
    let start = Math.max(0, from - CONTEXT);
    if (isLow(text, start)) start++;
    let end = Math.min(text.length, to + CONTEXT);
    if (end > to && isHigh(text, end - 1)) end--;
    return { quote: text.slice(from, to), prefix: text.slice(start, from), suffix: text.slice(to, end) };
}

/** The start indexes of a needle in a text. */
function positions(text, needle) {
    const out = [];
    for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) out.push(at);
    return out;
}

function commonEnd(a, b) {
    let n = 0;
    while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
    return n;
}

function commonStart(a, b) {
    let n = 0;
    while (n < a.length && n < b.length && a[n] === b[n]) n++;
    return n;
}

/** 1 minus the edit distance of two texts divided by the longer length, or -1 as soon as it cannot be `min` or more. */
function similarity(a, b, min = 0) {
    const longer = Math.max(a.length, b.length);
    if (longer === 0) return 1;
    const most = (1 - min) * longer;
    const row = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 0; i < a.length; i++) {
        let previous = row[0];
        row[0] = i + 1;
        let smallest = row[0];
        for (let j = 0; j < b.length; j++) {
            const current = row[j + 1];
            row[j + 1] = Math.min(row[j + 1] + 1, row[j] + 1, previous + (a[i] === b[j] ? 0 : 1));
            previous = current;
            if (row[j + 1] < smallest) smallest = row[j + 1];
        }
        if (smallest > most) return -1;
    }
    return 1 - row[b.length] / longer;
}

/**
 * The range of an anchor in a text: { from, to }, or null (orphaned). First the exact quote (where it
 * is more than once, the place with the most context; a quote shorter than NEAR characters needs
 * SHORT_CONTEXT characters of its context), then the text between the context when it is like the quote
 * (the quote changed a little). That search stops after MAX_WORK steps, and adds its steps to
 * `spent.work`: the caller can limit the searches of many anchors.
 */
export function findAnchor({ quote, prefix = '', suffix = '' }, text, spent = { work: 0 }) {
    if (!quote) return null;
    // Indexes are UTF-16 code units, as in CKEditor's model; the similarity compares code points.
    const q = [...quote];

    let best = null;
    let bestScore = -1;
    for (const at of positions(text, quote)) {
        const score = commonEnd(text.slice(0, at), prefix) + commonStart(text.slice(at + quote.length), suffix);
        if (score > bestScore) [best, bestScore] = [at, score];
    }
    // A short quote without its context is most likely the same word in other text: the commented text
    // is gone. The spaces around a word are context that every word has, so one character on each side
    // is not enough.
    const lone = q.length < NEAR && bestScore < Math.min(SHORT_CONTEXT, prefix.length + suffix.length);
    if (best !== null && !lone) return { from: best, to: best + quote.length };

    const before = [...prefix].slice(-NEAR).join('');
    const after = [...suffix].slice(0, NEAR).join('');
    if (!before && !after) return null;
    // At most MAX_PLACES places after the prefix, each with the nearest suffix after it: a text with the
    // context very often costs no more time.
    const starts = before ? positions(text, before).slice(0, MAX_PLACES).map((at) => at + before.length) : [0];
    const ends = after ? positions(text, after) : [text.length];
    const limit = 2 * q.length + 20;
    let found = null;
    let foundScore = MIN_SIMILARITY;
    let e = 0;
    let used = 0;
    for (const from of starts) {
        while (e < ends.length && ends[e] <= from) e++;
        const to = ends[e];
        // A code point is one or two code units: more than 2 * limit units is too long.
        if (to === undefined || to - from > 2 * limit) continue;
        const between = [...text.slice(from, to)];
        // The difference of the lengths alone can make the similarity too small.
        if (between.length > limit || 1 - Math.abs(between.length - q.length) / Math.max(between.length, q.length) < foundScore) continue;
        const work = between.length * q.length;
        // The first place is always compared.
        if (used > 0 && used + work > MAX_WORK) break;
        used += work;
        const score = similarity(between, q, foundScore);
        if (score >= foundScore) [found, foundScore] = [{ from, to }, score];
    }
    spent.work += used;
    return found;
}
