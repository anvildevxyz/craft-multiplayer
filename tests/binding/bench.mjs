// Binding time for each keystroke, for a small and a large document. Run: npm run bench
// Exit code 1 if the large document's median is more than 2× the small one's, or the editors differ.
import { chromium } from 'playwright';
import { serve } from './serve.mjs';

const [small, large, keys] = [20, 600, 200];
const port = +(process.env.PORT || 8767);
const srv = await serve(port, 'bench.html');
const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
const page = await browser.newPage();
const errors = []; page.on('pageerror', (e) => errors.push(e.message));
await page.goto(`http://127.0.0.1:${port}/`); await page.waitForFunction('window.ready');
// One run to warm up the JIT, then the measured runs.
await page.evaluate(([s, k]) => window.bench(s, k), [small, keys]);
const a = await page.evaluate(([s, k]) => window.bench(s, k), [small, keys]);
const b = await page.evaluate(([s, k]) => window.bench(s, k), [large, keys]);
// CKEditor's own time, without the binding: shown, not checked.
const plain = await page.evaluate(([s, k]) => window.bench(s, k, false), [large, keys]);
await browser.close(); srv.close();
const ms = (v) => `${v.toFixed(3)} ms`;
let failed = errors.length > 0 || !a.same || !b.same;
for (const [name, x] of [['local', 'local'], ['remote', 'remote']]) {
  const ratio = b[x] / a[x];
  // Below 0.1 ms a ratio is noise: the timer is too coarse.
  const ok = ratio <= 2 || b[x] < 0.1;
  if (!ok) failed = true;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${small} paragraphs ${ms(a[x])}, ${large} paragraphs ${ms(b[x])} (×${ratio.toFixed(2)})`);
}
console.log(`CKEditor alone, ${large} paragraphs: ${ms(plain.local)} for each keystroke`);
if (!a.same || !b.same) console.log('FAIL the editors differ');
if (errors.length) console.log('PAGE ERRORS', errors);
process.exit(failed ? 1 : 0);
