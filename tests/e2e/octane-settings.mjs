// End-to-end test: a settings change applies at once on long-running servers (Octane), as on PHP-FPM.
//
//   CRAFT_PASSWORD=… URL_A=http://127.0.0.1:18000 URL_B=http://127.0.0.1:18001 \
//   SET_RATE='<shell command that saves clientEventRate={rate}; {rate} empty = none>' node tests/e2e/octane-settings.mjs
//
// Each Octane worker keeps the plugin instance between requests. The test saves the setting
// `clientEventRate` through Craft's API (in another process), then reads the config answer of both
// servers several times, so that every worker answers.
import { launch } from './browser.mjs';
import { check, finish, fixture, login } from './helpers.mjs';

const servers = [process.env.URL_A, process.env.URL_B];
const SET_RATE = process.env.SET_RATE;
if (!servers[0] || !servers[1] || !SET_RATE) {
    console.error('Set URL_A, URL_B and SET_RATE.');
    process.exit(2);
}

const browser = await launch();
const pages = [await login(browser, process.env.USER_A ?? 'e2e-a', null, servers[0]), await login(browser, process.env.USER_B ?? 'e2e-b', null, servers[1])];
const rateOf = (page, server) =>
    page.evaluate(async (url) => (await (await fetch(url, { headers: { Accept: 'application/json' } })).json())?.limits?.rate ?? null, `${server}/admin/actions/multiplayer/config`);
/** The rates that the servers answer, from 6 requests each. */
async function rates() {
    const seen = new Set();
    for (let k = 0; k < 6; k++) for (const [i, page] of pages.entries()) seen.add(await rateOf(page, servers[i]));
    return [...seen];
}
const setRate = (rate) => fixture(SET_RATE, { rate });

const before = await rates();
check(before.length === 1 && before[0] !== 3, `Both servers answer one rate before the change (${before})`);
setRate('3');
const after = await rates();
check(after.length === 1 && after[0] === 3, `Both servers answer the new rate at once (${after})`);
setRate('');
const reset = await rates();
check(reset.length === 1 && reset[0] === before[0], `Both servers answer the old rate after the reset (${reset})`);

await browser.close();
finish();
