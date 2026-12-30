// End-to-end test: the watch role.
//
//   tests/run.sh watch
//   CRAFT_PASSWORD=… CRAFT_URL=… ENTRY_PATH=… WATCH_ON=… WATCH_OFF=… node tests/e2e/watch.mjs
//
// WATCH_ON turns the setting `watchRole` on and gives the viewer (view permissions only) the permission
// "Watch live sessions" (tests/fixtures/watch-role.php); WATCH_OFF takes both back. With the watch role
// on, the viewer joins the live entry as a watcher: the presence bars mark the watcher, the watcher sees
// A's live text, the watcher's form is read-only and sends no autosave, and a forged update from the
// watcher's page does not reach A. With the watch role off, the viewer gets no room.
import { launch } from './browser.mjs';
import { barText, check, finish, fixture, inputOf, open as openAs, ready, required, until, valueIs } from './helpers.mjs';

const { ENTRY_PATH, WATCH_ON, WATCH_OFF } = required('CRAFT_URL', 'ENTRY_PATH', 'WATCH_ON', 'WATCH_OFF');
const USER_A = process.env.USER_A ?? 'e2e-a';
const VIEWER = process.env.VIEWER ?? 'e2e-viewer';
const SUBTITLE = ['fields', 'subtitle'];

const browser = await launch();
const open = (user, name) => openAs(browser, user, name, ENTRY_PATH);
try {
    check(fixture(WATCH_ON) === 'watch on', 'the watch role is on, and the viewer may watch');
    const a = await open(USER_A, 'A');
    const v = await open(VIEWER, 'V');
    // The requests of the watcher's page that could store something (not the plugin's own).
    const saves = [];
    v.on('request', (request) => {
        if (request.method() !== 'GET' && !request.url().includes('multiplayer') && /save|draft/i.test(request.url())) saves.push(request.url());
    });
    check((await ready(a)) && (await ready(v)), 'A and the watcher join the room');

    // 1. The bars mark the watcher.
    check(await until(a, () => document.querySelector('.mp-bar__label')?.textContent.includes('(watching)')), `A's bar marks the watcher (${await barText(a)})`);
    check(await until(v, () => document.querySelector('.mp-bar__label')?.textContent.includes('You watch')), `the watcher's bar tells that they watch (${await barText(v)})`);
    check((await a.locator('.mp-bar__avatar[data-watch]').count()) === 1, "A sees the watcher's avatar marked");

    // 2. The watcher sees A's live text.
    const text = `Watched ${Date.now()}`;
    await inputOf(a, SUBTITLE).fill(text);
    check(await valueIs(v, SUBTITLE, text), 'the watcher sees the live text');

    // 3. The watcher's form is read-only.
    const readOnly = await v.evaluate((key) => {
        const box = document.querySelector(`[data-ui-control-path='${key}']`);
        const input = box?.querySelector('input, textarea');
        return Boolean(box?.closest('[inert]') || input?.readOnly || input?.disabled);
    }, JSON.stringify(SUBTITLE));
    check(readOnly, "the watcher's subtitle is read-only");

    // 4. A forged update from the watcher's page does not reach A.
    await v.evaluate(() => {
        const { Y, session } = window.CraftMultiplayer;
        const forged = new Y.Doc();
        forged.getMap('form-values').set('["fields","category"]\u001f', '"forged"');
        const d = btoa(String.fromCharCode(...Y.encodeStateAsUpdate(forged)));
        session.transport.whisper({ t: 'upd', m: 990_001, i: 0, n: 1, us: 1, d });
    });
    await a.waitForTimeout(2000);
    const forgedOnA = await a.evaluate(() => window.CraftMultiplayer.session.doc.getMap('form-values').get('["fields","category"]\u001f') === '"forged"');
    check(!forgedOnA, 'the forged update of the watcher does not reach A');
    check(await until(a, () => [...document.querySelectorAll('.mp-notice')].some((n) => n.textContent.includes('no longer reach you'))), 'A sees that the changes of the watcher no longer reach them');

    // 5. No autosave from the watcher's page.
    check(saves.length === 0, `the watcher's page sends no autosave (${saves.join(', ')})`);
    await v.context().close();

    // 6. With the watch role off, the viewer gets no room.
    check(fixture(WATCH_OFF) === 'watch off', 'the watch role is off');
    const v2 = await open(VIEWER, 'V2');
    await v2.waitForTimeout(4000);
    const members = await a.evaluate(() => window.CraftMultiplayer.session.transport.members().map((m) => String(m.name)));
    check(!(await v2.evaluate(() => Boolean(window.CraftMultiplayer?.session?.ready))) || members.length === 1, `the viewer does not join the room (${members.join(', ')})`);
} finally {
    fixture(WATCH_OFF);
    await browser.close();
}
finish();
