// Checks that each translation file (lang/<locale>/multiplayer.php) has every text that the plugin
// translates: t('…') in resources/js; t('…', category: 'multiplayer'), $t('…'), self::t('…') (the
// diagnostics) and LABEL = '…' (the activity log labels, which Craft translates) in src; and
// '…'|t('multiplayer') in resources/templates. A text without a translation shows in English, so a
// missing one fails here before a release.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('../../', import.meta.url).pathname;
const read = (path) => readFileSync(join(root, path), 'utf8');
const quoted = String.raw`'((?:[^'\\]|\\.)*)'`;

const used = new Set();
for (const file of readdirSync(join(root, 'resources/js')).filter((f) => f.endsWith('.js'))) {
    for (const m of read(`resources/js/${file}`).matchAll(new RegExp(String.raw`\bt\(` + quoted, 'g'))) used.add(m[1]);
}
for (const file of readdirSync(join(root, 'src'), { recursive: true }).filter((f) => f.endsWith('.php'))) {
    const php = read(`src/${file}`);
    for (const m of php.matchAll(new RegExp(String.raw`(?:\$t|self::t)\(` + quoted, 'g'))) used.add(m[1]);
    for (const m of php.matchAll(new RegExp(String.raw`\bLABEL = ` + quoted, 'g'))) used.add(m[1]);
    for (const m of php.matchAll(new RegExp(String.raw`\bt\(` + quoted + String.raw`,\s*category: 'multiplayer'`, 'g'))) used.add(m[1]);
}

for (const file of readdirSync(join(root, 'resources/templates'), { recursive: true }).filter((f) => f.endsWith('.twig'))) {
    for (const m of read(`resources/templates/${file}`).matchAll(new RegExp(quoted + String.raw`\|t\('multiplayer'`, 'g'))) used.add(m[1]);
}

let failed = 0;
const locales = readdirSync(join(root, 'lang'));
for (const locale of locales) {
    const php = read(`lang/${locale}/multiplayer.php`);
    const keys = new Set([...php.matchAll(new RegExp(String.raw`^\s*` + quoted + ' =>', 'gm'))].map((m) => m[1]));
    const missing = [...used].filter((k) => !keys.has(k));
    const unused = [...keys].filter((k) => !used.has(k));
    for (const k of missing) console.log(`FAIL  ${locale}: no translation for "${k}"`);
    for (const k of unused) console.log(`FAIL  ${locale}: "${k}" is not used any more`);
    failed += missing.length + unused.length;
    if (!missing.length && !unused.length) console.log(`PASS  ${locale}: all ${used.size} texts`);
}

if (used.size < 20 || !locales.length) {
    console.log(`FAIL  found only ${used.size} texts in ${locales.length} locales: the patterns do not match the code any more`);
    failed++;
}
if (failed) {
    console.log(`${failed} translation checks failed.`);
    process.exit(1);
}
console.log('translations: all checks passed');
