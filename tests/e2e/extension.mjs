// End-to-end test of the API for field types of other plugins (resources/js/registry.js):
//
//   CRAFT_PASSWORD=… DRAFT_PATH=… node tests/e2e/extension.mjs
//
// Both pages register, after their room is ready (as a plugin script that loads late does):
// - fields.own() for the Lightswitch component: a small binder that keeps the value in api.map().
//   A's switch must reach B through the binder, and the binder's cleanup must run when the page goes.
// - fields.text() for the Color component (a hex string): the field becomes a text field, and its
//   value syncs. The text merge itself is the Title field's code, which fields.mjs tests.
import { launch } from './browser.mjs';
import { check, finish, inputOf, login, ready, required, until } from './helpers.mjs';

const { DRAFT_PATH } = required('CRAFT_URL', 'DRAFT_PATH');
const USER_A = process.env.USER_A ?? 'e2e-a';
const USER_B = process.env.USER_B ?? 'e2e-b';
const SWITCH = ['fields', 'featured'];
const COLOR = ['fields', 'accent'];

function register(page) {
    return page.evaluate(
        ({ own, text }) => {
            const mp = window.CraftMultiplayer;
            const component = (path) => mp.session.form.control(path)?.control?.component;
            const ownComponent = component(own);
            const textComponent = component(text);
            window.__own = { bound: 0, released: 0, writes: 0 };
            mp.fields.own(ownComponent, {
                bind(api) {
                    window.__own.bound++;
                    (window.__own.paths ??= []).push(JSON.stringify(api.path));
                    const map = api.map();
                    let last = JSON.stringify(api.read() ?? null);
                    if (!map.has('v') && api.mayCreate()) api.doc.transact(() => map.set('v', api.read() ?? null), api.origin);
                    const onMap = (event, transaction) => {
                        if (transaction.origin === api.origin) return;
                        last = JSON.stringify(map.get('v') ?? null);
                        api.write(map.get('v') ?? null);
                        window.__own.writes++;
                    };
                    map.observe(onMap);
                    const timer = setInterval(() => {
                        const now = JSON.stringify(api.read() ?? null);
                        if (now === last) return;
                        last = now;
                        api.doc.transact(() => map.set('v', api.read() ?? null), api.origin);
                    }, 150);
                    return () => {
                        map.unobserve(onMap);
                        clearInterval(timer);
                        window.__own.released++;
                    };
                },
            });
            mp.fields.text(textComponent);
            return { ownComponent, textComponent };
        },
        { own: SWITCH, text: COLOR },
    );
}

const kinds = (page) => page.evaluate(() => Object.fromEntries(window.CraftMultiplayer.status().form.map((f) => [f.key, f.kind])));

const browser = await launch();
const a = await login(browser, USER_A, DRAFT_PATH);
const b = await login(browser, USER_B, DRAFT_PATH);
check((await ready(a)) && (await ready(b)), 'A and B join the room');
const components = await register(a);
await register(b);
console.log(`  components: ${JSON.stringify(components)}`);
await a.waitForTimeout(1200);

const kindsA = await kinds(a);
check(kindsA[JSON.stringify(SWITCH)] === 'own', `the Lightswitch gets the plugin's binder after a late registration (${kindsA[JSON.stringify(SWITCH)]})`);
check(kindsA[JSON.stringify(COLOR)] === 'text', `the Color field becomes a text field (${kindsA[JSON.stringify(COLOR)]})`);
// The binder runs once for each Lightswitch control: Featured, the Matrix block flags, the entry's status.
const paths = await a.evaluate(() => window.__own.paths);
check(paths.filter((p) => p === JSON.stringify(SWITCH)).length === 1 && new Set(paths).size === paths.length, `the binder runs once for each Lightswitch (${paths.length}: ${paths.join(' ')})`);

// The binder carries A's switch to B.
const switchValue = (page) => page.evaluate((path) => window.CraftMultiplayer.session.form.read(path)?.value ?? null, SWITCH);
const before = await switchValue(b);
await a.locator(`[data-ui-control-path='${JSON.stringify(SWITCH)}'] [role=switch], [data-ui-control-path='${JSON.stringify(SWITCH)}'] button`).first().click();
check(await until(b, () => window.__own.writes > 0), 'B gets the switch through the binder');
check(await until(b, ([path, old]) => window.CraftMultiplayer.session.form.read(path)?.value !== old, [SWITCH, before]), `B's Lightswitch changes (${before} to ${await switchValue(b)})`);

// The Color field as text: A's value reaches B.
await inputOf(a, COLOR).fill('aabbcc');
check(await until(b, (path) => /aabbcc/i.test(document.querySelector(`[data-ui-control-path='${path}'] input:not([type=hidden])`)?.value ?? ''), JSON.stringify(COLOR)), `B's Color field shows A's text (${await inputOf(b, COLOR).inputValue()})`);

// The cleanup runs when the room ends: an Inertia visit leaves the page without a reload.
// Craft asks before it leaves a form with changes: accept, as a user who leaves would.
a.removeAllListeners('dialog');
a.on('dialog', (dialog) => dialog.accept());
await a.getByRole('link', { name: 'Dashboard' }).first().click();
check(await until(a, () => window.__own.released === window.__own.paths.length && window.CraftMultiplayer.session === null), `the binder's cleanup runs when A leaves the entry (${await a.evaluate(() => JSON.stringify({ released: window.__own.released, url: location.pathname, session: !!window.CraftMultiplayer.session, component: history.state?.page?.component }))})`);

await browser.close();
finish();
