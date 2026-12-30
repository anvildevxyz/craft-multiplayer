// Fuzz test of the binding (index.html): two editors make random concurrent edits; both must end equal.
// Run: npm run fuzz (flat content) or npm run fuzz:nested. Arguments: seeds, steps, mode (flat or nested).
// SEEDS overrides the number of seeds. Exit code 1 if a run fails.
// DROP_UPDATE=1 loses one update in each run on purpose: the runs must fail (a check of this test).
import { chromium } from 'playwright';
import { serve } from './serve.mjs';
const port = +(process.env.PORT || 8765);
const srv = await serve(port, 'index.html');
const exe = process.env.CHROME;
const browser = await chromium.launch(exe ? { executablePath: exe } : {});
const page = await browser.newPage(); page.on('pageerror', e => console.log('PAGEERROR', e.message));
if (process.env.DROP_UPDATE) await page.addInitScript(() => { window.dropUpdate = true; });
if (process.env.TRACE) page.on('console', m => console.log('TRACE', m.text()));
await page.goto(`http://127.0.0.1:${port}/` + (process.env.TRACE ? '?trace' : '')); await page.waitForFunction('window.ready');
const seeds = +(process.env.SEEDS || process.argv[2] || 20), steps = +(process.argv[3] || 200), mode = process.argv[4] || 'flat';
let fail = 0; const stats = { ordered: { runs: 0, failed: 0 }, shuffled: { runs: 0, failed: 0 } };
const only = process.env.SEED ? +process.env.SEED : null;
for (const shuffle of [false, true]) for (let s = only ?? 1; s <= (only ?? seeds); s++) {
  const t0 = Date.now(); let r; try { r = await page.evaluate(([s, n, sh, m]) => window.run(s, n, sh, m).catch((e) => ({ seed: s, shuffle: sh, fatal: String(e && e.message), stack: String(e && e.stack).slice(0, 1500), equalData: false, checkA: [], checkB: [], errors: [] })), [s, steps, shuffle, mode]); } catch (e) { console.log('THROW seed', s, 'shuffle', shuffle, e.message.slice(0,120)); console.log(JSON.stringify(await page.evaluate(() => globalThis.__debug), null, 1)); process.exit(1); }
  stats.rebuilds = (stats.rebuilds ?? 0) + (r.rebuilds ?? 0); stats.maxGuard = Math.max(stats.maxGuard ?? 0, r.guard ?? 0); stats.maxMs = Math.max(stats.maxMs ?? 0, Date.now() - t0);
  if (process.env.VERBOSE) console.log(`seed ${s} shuffle=${shuffle} ${Date.now() - t0} ms guard=${r.guard} ops=${JSON.stringify(r.ops)}`);
  const ok = !r.livelock && (shuffle || !r.drift) && r.equalData && r.equalY && !r.checkA.length && !r.checkB.length && !r.errors.length && !r.ragged;
  stats[shuffle?'shuffled':'ordered'].runs++; if (!ok) { stats[shuffle?'shuffled':'ordered'].failed++; fail++; if (fail <= 3) console.log(JSON.stringify(r, null, 1)); }
}
console.log(`mode=${mode} steps=${steps}`, JSON.stringify(stats));
await browser.close(); srv.close();
process.exit(fail ? 1 : 0);
