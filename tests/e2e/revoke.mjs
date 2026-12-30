// End-to-end test: a member whose access the server revokes leaves the room at once.
//
//   CRAFT_PASSWORD=… ENTRY_PATH=… REVOKE='<shell command>' RESTORE='<shell command>' node tests/e2e/revoke.mjs
//
// A (admin) and E (an editor with the co-edit permission) co-edit the live entry. REVOKE takes the
// co-edit permission from E. Then E's page must stop live editing with a notice, A must drop E from
// the room, and A must ignore any further message that the server stamps with E's user ID (as a
// changed browser script could still send on the channel: E's page keeps its channel open, see
// stayOnChannel). Then B joins: B must also ignore E, though E's page is still on the channel.
// RESTORE gives the permission back.
import { execSync } from 'node:child_process';
import { launch } from './browser.mjs';
import { check, finish, login, noticeText, ready, required, stayOnChannel, until } from './helpers.mjs';

const { ENTRY_PATH } = required('CRAFT_URL', 'ENTRY_PATH', 'REVOKE', 'RESTORE');
const USER_A = process.env.USER_A ?? 'e2e-a';
const USER_B = process.env.USER_B ?? 'e2e-b';
const EDITOR = process.env.EDITOR ?? 'e2e-editor';
const run = (command) => command && execSync(command, { stdio: 'ignore' });

const browser = await launch();
run(process.env.RESTORE);
const a = await login(browser, USER_A, ENTRY_PATH);
const e = await login(browser, EDITOR);
const eChannel = await stayOnChannel(e);
await e.goto(`${new URL(e.url()).origin}${ENTRY_PATH}`);
check((await ready(a)) && (await ready(e)), `${USER_A} and ${EDITOR} join the live entry room`);
const editorId = await e.evaluate(() => String(window.CraftMultiplayer.session.context.userId));
check(await until(a, (id) => window.CraftMultiplayer.status().members.some((m) => String(m.id) === id), editorId), `${USER_A} sees ${EDITOR} in the room`);
console.log(`  transport: ${await a.evaluate(() => window.CraftMultiplayer.status().transport)}`);
// The held channel works: before the revoke, A gets a message that E sends on it.
const clients = () => a.evaluate(() => window.CraftMultiplayer.session.awareness.states().map((s) => String(s.clientId)));
await eChannel.send({ t: 'aw', c: 'probe', u: { id: editorId, name: 'x' }, s: null, o: ['page'] });
check(await until(a, () => window.CraftMultiplayer.session.awareness.states().some((s) => String(s.clientId) === 'probe'), null, 10000), `${USER_A} gets a message from ${EDITOR}'s held channel (${JSON.stringify(await clients())})`);

run(process.env.REVOKE);
check(
    await until(e, () => window.CraftMultiplayer.session === null && /access to this room changed/.test(document.querySelector('.mp-notice')?.textContent ?? ''), null, 15000),
    `${EDITOR}'s page stops live editing with a notice (${await noticeText(e)})`,
);
check(await until(a, (id) => window.CraftMultiplayer.session.transport.revokedUsers().includes(id), editorId, 15000), `${USER_A} marks ${EDITOR} as revoked`);
check(await until(a, (id) => !window.CraftMultiplayer.status().members.some((m) => String(m.id) === id), editorId), `${USER_A}'s room no longer lists ${EDITOR}`);

// A message from E's channel after the revoke: the server stamps it with E's ID.
const answer = await eChannel.send({ t: 'aw', c: 'still-here', u: { id: editorId, name: 'x' }, s: null, o: ['page'] });
if (answer !== null) console.log(`  the relay answered E's message with HTTP ${answer}`);
await a.waitForTimeout(1500);
const after = await clients();
check(!after.includes('still-here'), `${USER_A} ignores a message from ${EDITOR} after the revoke (${JSON.stringify(after)})`);
check(await a.evaluate(() => window.CraftMultiplayer.session !== null), `${USER_A} keeps live editing`);

// B joins after the revoke. E's page is still on the channel, but B gets the server's list first.
const b = await login(browser, USER_B, ENTRY_PATH);
check(await ready(b), `${USER_B} joins the room after the revoke`);
check(await b.evaluate((id) => window.CraftMultiplayer.session.transport.revokedUsers().includes(id), editorId), `${USER_B} knows that ${EDITOR} is revoked (${JSON.stringify(await b.evaluate(() => window.CraftMultiplayer.session.transport.revokedUsers()))})`);
check(await b.evaluate((id) => !window.CraftMultiplayer.status().members.some((m) => String(m.id) === id), editorId), `${USER_B}'s room does not list ${EDITOR}`);
await eChannel.send({ t: 'aw', c: 'late-probe', u: { id: editorId, name: 'x' }, s: null, o: ['page'] });
await b.waitForTimeout(1500);
const atB = await b.evaluate(() => window.CraftMultiplayer.session.awareness.states().map((s) => String(s.clientId)));
check(!atB.includes('late-probe'), `${USER_B} ignores a message from ${EDITOR} that came after B joined (${JSON.stringify(atB)})`);

run(process.env.RESTORE);
await browser.close();
finish();
