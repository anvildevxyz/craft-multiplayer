// End-to-end test: a member with a protected field.
//
//   CRAFT_PASSWORD=… DRAFT_PATH=… CONDITION='<shell command>' STATE='<shell command>' node tests/e2e/protected.mjs
//
// CONDITION (tests/fixtures/field-condition.php, with {kind}) makes the field `summary` read-only
// (KIND=readonly, the default) or hidden (KIND=hidden) for users who are not admins. STATE prints the
// stored fields of the shared draft (draft-fields.php).
//
// A (admin) writes the summary in the shared draft. E (an editor) joins.
// E's member data names the protected field, E's form shows it read-only (or not at all), and E's page
// never writes it. E edits the subtitle, A gets it. A forged update of E to the summary does not reach
// A (the UpdateGuard). A leaves, and E's autosave keeps A's summary.
import { launch } from './browser.mjs';
import { check, finish, fixture, inputOf, login, ready, required, until, valueIs } from './helpers.mjs';

const { DRAFT_PATH, CONDITION, STATE } = required('CRAFT_URL', 'DRAFT_PATH', 'CONDITION', 'STATE');
const USER_A = process.env.USER_A ?? 'e2e-a';
const EDITOR = process.env.EDITOR ?? 'e2e-editor';
const KIND = process.env.KIND ?? 'readonly';
const SUMMARY = ['fields', 'summary'];
const SUBTITLE = ['fields', 'subtitle'];

/** Waits until the stored draft matches, and returns the last stored fields. */
async function stored(page, match, timeout = 20000) {
    const end = Date.now() + timeout;
    let state = fixture(STATE);
    while (!match(state) && Date.now() < end) {
        await page.waitForTimeout(1000);
        state = fixture(STATE);
    }
    return state;
}

console.log(`  ${fixture(CONDITION, { kind: KIND })}`);
const browser = await launch();
try {
    const stamp = Date.now();
    const adminText = `Summary of the admin ${stamp}`;
    const editorText = `Subtitle of the editor ${stamp}`;

    const a = await login(browser, USER_A, DRAFT_PATH);
    check(await ready(a), `${USER_A} joins the shared draft`);
    await inputOf(a, SUMMARY).fill(adminText);

    const e = await login(browser, EDITOR, DRAFT_PATH);
    check(await ready(e), `${EDITOR} joins although the summary is ${KIND} for them`);
    const own = await e.evaluate(() => {
        const session = window.CraftMultiplayer.session;
        return session.transport.policyOf(session.context.userId);
    });
    check(own?.['fields.summary'] === KIND, `${EDITOR}'s member data names the field (${JSON.stringify(own)})`);
    const editorId = await e.evaluate(() => String(window.CraftMultiplayer.session.context.userId));
    check(
        await until(a, ([id, kind]) => window.CraftMultiplayer.session.transport.policyOf(id)?.['fields.summary'] === kind, [editorId, KIND]),
        `${USER_A} knows the protected field of ${EDITOR}`,
    );

    if (KIND === 'hidden') {
        check((await inputOf(e, SUMMARY).count()) === 0, `${EDITOR}'s form does not show the hidden field`);
    } else {
        check(await valueIs(e, SUMMARY, adminText), `${EDITOR}'s form shows the room's summary`);
        const locked = await inputOf(e, SUMMARY).evaluate((input) => input.readOnly || input.disabled || Boolean(input.closest('[inert]')));
        check(locked, `${EDITOR}'s summary is read-only`);
    }

    await inputOf(e, SUBTITLE).fill(editorText);
    check(await valueIs(a, SUBTITLE, editorText), `${USER_A} gets ${EDITOR}'s subtitle: the other fields stay open`);
    const both = await stored(a, (s) => s.subtitle === editorText && s.summary === adminText);
    check(both.subtitle === editorText && both.summary === adminText, `the draft stores both changes (${JSON.stringify({ subtitle: both.subtitle, summary: both.summary })})`);

    // A changed script on E's page writes the protected summary into the room. A's UpdateGuard
    // drops the update: A's summary keeps its value, and A sees a notice.
    await e.evaluate(() => window.CraftMultiplayer.session.doc.getMap('form-text').get('["fields","summary"]').insert(0, 'FORGED '));
    const noticed = await until(a, () => [...document.querySelectorAll('.mp-notice')].some((notice) => notice.textContent.includes('no longer reach you')));
    check(noticed, `${USER_A} sees that ${EDITOR}'s changes no longer reach them`);
    check(await valueIs(a, SUMMARY, adminText, 3000), `${USER_A}'s summary keeps its value (${await inputOf(a, SUMMARY).inputValue()})`);

    // Only E is left: the next autosave is E's.
    await a.context().close();
    const later = `${editorText} (later)`;
    await inputOf(e, SUBTITLE).fill(later);
    const after = await stored(e, (s) => s.subtitle === later);
    check(after.subtitle === later, `${EDITOR}'s autosave stores the subtitle (${after.subtitle})`);
    check(after.summary === adminText, `${EDITOR}'s autosave keeps ${USER_A}'s summary (${after.summary})`);
} finally {
    fixture(CONDITION, { kind: '' });
    await browser.close();
}
finish();
