// Burst test: the transport under load, on any channel (Reverb, Pusher, HTTP relay).
//
// User A writes 200 small Yjs changes in 4 seconds, about 50 updates a second. That is more than
// Pusher's limit of 10 client events a second. User B must get every change, and the server must
// report no rate-limit error (WebSocket only).
//
//   CRAFT_PASSWORD=… node tests/e2e/burst.mjs
//
// The changes go to a Yjs map that no field uses ('e2e-burst'), so the draft content does not change.

import { launch } from './browser.mjs';
import { required, signIn } from './helpers.mjs';

const { CRAFT_URL: BASE, DRAFT_PATH } = required('CRAFT_URL', 'DRAFT_PATH');
const USER_A = process.env.USER_A ?? 'e2e-a';
const USER_B = process.env.USER_B ?? 'e2e-b';
const PASSWORD = process.env.CRAFT_PASSWORD;
const COUNT = Number(process.env.COUNT ?? 200);

if (!PASSWORD) {
    console.error('Set CRAFT_PASSWORD.');
    process.exit(2);
}

let failed = 0;
const check = (ok, label) => {
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
};

async function open(browser, user) {
    const page = await (await browser.newContext({ ignoreHTTPSErrors: true })).newPage();
    page.rateErrors = 0;
    page.on('websocket', (ws) =>
        ws.on('framereceived', (frame) => {
            if (String(frame.payload).includes('pusher:error')) page.rateErrors++;
        }),
    );
    await signIn(page, user, BASE);
    await page.goto(`${BASE}${DRAFT_PATH}`);
    await page.waitForFunction(() => window.CraftMultiplayer?.status()?.ready, null, { timeout: 20000 });
    return page;
}

const browser = await launch();
try {
    const a = await open(browser, USER_A);
    const b = await open(browser, USER_B);
    await b.waitForFunction(() => window.CraftMultiplayer.status().members.length >= 2, null, { timeout: 15000 });
    const transport = await a.evaluate(() => window.CraftMultiplayer.status().transport);
    console.log(`Transport: ${transport}`);

    const started = Date.now();
    await a.evaluate(async (count) => {
        const map = window.CraftMultiplayer.session.doc.getMap('e2e-burst');
        for (let i = 0; i < count; i++) {
            map.set(`k${i}`, i);
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
    }, COUNT);
    const written = Date.now() - started;

    let got = 0;
    for (let i = 0; i < 80 && got < COUNT; i++) {
        await b.waitForTimeout(250);
        got = await b.evaluate(() => window.CraftMultiplayer.session.doc.getMap('e2e-burst').size);
    }
    const total = Date.now() - started;
    check(got === COUNT, `B gets all ${COUNT} changes (${got}; A wrote for ${written} ms, B had all after ${total} ms)`);
    check(total - written < 6000, `B is no more than 6 s behind (${total - written} ms)`);
    if (transport === 'echo') check(a.rateErrors === 0, `The server reports no rate-limit error to A (${a.rateErrors})`);

    // Clean up, so that the next run starts empty.
    await a.evaluate(() => {
        const map = window.CraftMultiplayer.session.doc.getMap('e2e-burst');
        window.CraftMultiplayer.session.doc.transact(() => [...map.keys()].forEach((key) => map.delete(key)));
    });
} finally {
    await browser.close();
}

console.log(failed ? `${failed} checks failed.` : 'All checks passed.');
process.exit(failed ? 1 : 0);
