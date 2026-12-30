// A small static file server for the binding pages. It listens on 127.0.0.1 only and answers 404 for
// a path outside this folder (also with `..` or an encoded `%2e%2e`).
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const dir = path.dirname(new URL(import.meta.url).pathname);
const types = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.html': 'text/html' };

/** The file in this folder for a request URL, or null. */
function fileOf(url, index) {
    let name;
    try {
        name = decodeURIComponent(String(url).split('?')[0]);
    } catch {
        return null;
    }
    const file = path.resolve(dir, '.' + path.posix.normalize('/' + (name === '/' ? index : name)));
    const inside = path.relative(dir, file);
    if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) return null;
    return fs.existsSync(file) && fs.statSync(file).isFile() ? file : null;
}

/** Serves this folder on 127.0.0.1:port, with `index` for `/`. Resolves when the server listens. */
export function serve(port, index) {
    const server = http.createServer((req, res) => {
        const file = fileOf(req.url, index);
        if (!file) {
            res.writeHead(404);
            return res.end();
        }
        res.writeHead(200, { 'content-type': types[path.extname(file)] ?? 'application/octet-stream' });
        fs.createReadStream(file).pipe(res);
    });
    return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}
