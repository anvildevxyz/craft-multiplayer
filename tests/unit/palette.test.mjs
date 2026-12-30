// Unit test of the presence colors (colorOf in resources/js/avatars.js): white text (name tags,
// avatar initials) on each color has a WCAG contrast of 4.5:1 or more, and a user ID keeps its color.
import assert from 'node:assert/strict';
import { colorOf } from '../../resources/js/avatars.js';

/** The relative luminance of a #rrggbb color (WCAG 2.x). */
const luminance = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
    const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (light + 0.05) / (dark + 0.05);
};

// The palette: the colors of the user IDs 0, 1, 2, … until the first color comes again.
const palette = [];
for (let id = 0; !palette.includes(colorOf(id)); id++) palette.push(colorOf(id));
assert.equal(palette.length, 8, `8 colors (${palette.join(', ')})`);

for (const color of palette) {
    assert.match(color, /^#[0-9a-f]{6}$/i);
    const ratio = contrast(color, '#ffffff');
    assert.ok(ratio >= 4.5, `${color} on white: ${ratio.toFixed(2)}:1, not 4.5:1`);
}

// A user ID maps to the ID modulo the palette size. Not a number: index 0.
for (const id of [0, 1, 7, 8, 9, 15, 42, 1001]) assert.equal(colorOf(id), palette[id % 8]);
assert.equal(colorOf('12'), palette[4]);
assert.equal(colorOf(-3), palette[3]);
assert.equal(colorOf(undefined), palette[0]);
assert.equal(colorOf('x'), palette[0]);

console.log(`palette: all checks passed (lowest contrast ${Math.min(...palette.map((c) => contrast(c, '#ffffff'))).toFixed(2)}:1)`);
