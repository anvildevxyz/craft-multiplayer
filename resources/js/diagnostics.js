// The "Test connection" button of the plugin settings. The settings page has the button in a
// [data-multiplayer-diagnostics] box (Multiplayer::diagnosticsButton()). The loader (loader.js) loads
// this script at the first click. A click runs the server checks (actions/multiplayer/diagnostics,
// src/Diagnostics/Diagnostics.php), then the browser checks in the admin's test room (browser-checks.js),
// and shows each result below the button.

import { browserChecks } from './browser-checks.js';
import { postJson } from './channels.js';
import { t } from './i18n.js';
import { inertiaPage } from './page.js';

// Functions, so that t() reads the translations when the results show (and the translation test finds the texts).
const LABELS = { pass: () => t('Pass'), warn: () => t('Warning'), fail: () => t('Fail'), skip: () => t('Skipped') };
const COLORS = { pass: 'var(--success-color, #1f7a3a)', warn: 'var(--warning-color, #8a5a00)', fail: 'var(--error-color, #c0262d)' };

/** Shows the results in the box: one row for each check, with its status, message and fix. */
function renderResults(box, results) {
    const list = document.createElement('ul');
    list.dataset.multiplayerResultList = '';
    list.style.cssText = 'list-style: none; padding: 0; margin: 12px 0 0;';
    for (const result of results) {
        const row = document.createElement('li');
        row.dataset.check = result.name;
        row.dataset.status = result.status;
        row.style.cssText = 'margin: 0 0 10px;';
        const status = document.createElement('strong');
        status.textContent = `${LABELS[result.status]?.() ?? result.status} · ${result.name}`;
        status.style.color = COLORS[result.status] ?? '';
        const message = document.createElement('div');
        message.textContent = result.message;
        row.append(status, message);
        if (result.fix) {
            const fix = document.createElement('div');
            fix.className = 'light';
            fix.textContent = `${t('Fix:')} ${result.fix}`;
            row.append(fix);
        }
        list.append(row);
    }
    box.replaceChildren(list);
}

/** Shows one line of text in the box (a status while the checks run, or an error). */
function showText(box, text) {
    const line = document.createElement('p');
    line.textContent = text;
    box.replaceChildren(line);
}

/** Runs the server checks and the browser checks for a [data-multiplayer-diagnostics] box and shows the results. */
export async function runDiagnostics(container) {
    const button = container.querySelector('craft-button, button');
    const box = container.querySelector('[data-multiplayer-results]');
    const craft = inertiaPage()?.props?.craft;
    if (!craft?.actionUrl) return showText(box, t('The checks did not run: {error}', { error: t('no Craft page data') }));
    button.disabled = true;
    showText(box, t('Running the checks…'));
    try {
        const response = await postJson(craft, 'multiplayer/diagnostics', {});
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const { results = [], room } = await response.json();
        renderResults(box, results);
        if (!room) return;
        const status = document.createElement('p');
        status.textContent = t('Running the browser checks…');
        box.append(status);
        renderResults(box, [...results, ...(await browserChecks(craft, room))]);
    } catch (error) {
        showText(box, t('The checks did not run: {error}', { error: error.message }));
    } finally {
        button.disabled = false;
    }
}
