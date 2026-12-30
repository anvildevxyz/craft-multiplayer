// Copies CKEditor's own build (GPL, not in this repo) into this folder for the binding pages, when it
// is not here yet. It comes with craftcms/ckeditor: from the plugin's vendor folder (composer install
// in the plugin folder), else from the vendor folder of the project two levels up (plugins/<plugin>).
import fs from 'node:fs';
import path from 'node:path';

const dir = path.dirname(new URL(import.meta.url).pathname);
const plugin = path.resolve(dir, '../..');
const lib = 'craftcms/ckeditor/resources/assets/ckeditor/dist/lib';
const files = ['ckeditor5.js', 'ckeditor5.css'];

if (files.every((f) => fs.existsSync(path.join(dir, f)))) process.exit(0);
const from = [path.join(plugin, 'vendor', lib), path.resolve(plugin, '../../vendor', lib)].find((d) => files.every((f) => fs.existsSync(path.join(d, f))));
if (!from) {
    console.error(`No CKEditor build in vendor/${lib}: run composer install in the plugin folder.`);
    process.exit(1);
}
for (const f of files) fs.copyFileSync(path.join(from, f), path.join(dir, f));
console.log(`Copied CKEditor from ${path.relative(plugin, from) || from}`);
