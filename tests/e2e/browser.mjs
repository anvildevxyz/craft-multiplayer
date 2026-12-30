// The browser of the end-to-end suites: BROWSER=chromium (default), firefox or webkit (Safari's engine).
import { chromium, firefox, webkit } from 'playwright';

const TYPES = { chromium, firefox, webkit };

const BROWSER = process.env.BROWSER ?? 'chromium';

/**
 * Starts the browser. `testHooks`: each page has the plugin's debug flag before its scripts run, so the
 * plugin makes its test hooks (`CraftMultiplayer.testing`); a page without the flag has none.
 */
export async function launch({ testHooks = false } = {}) {
    const type = TYPES[BROWSER];
    if (!type) throw new Error(`Unknown BROWSER "${BROWSER}": use chromium, firefox or webkit.`);
    console.log(`  browser: ${BROWSER}`);
    const browser = await type.launch();
    // The suites look for English labels. WebKit takes the system language, and Craft shows the login
    // page in it, so fix the language (LOCALE, default en-US) for every context.
    const newContext = browser.newContext.bind(browser);
    browser.newContext = async (options = {}) => {
        const context = await newContext({ locale: process.env.LOCALE ?? 'en-US', ...options });
        if (testHooks) {
            await context.addInitScript(() => {
                try {
                    localStorage.setItem('multiplayer:debug', '1');
                } catch {
                    // A page without storage (about:blank).
                }
            });
        }
        // CPU_THROTTLE=4: each Chromium page runs 4 times slower, like a small CI runner.
        const rate = Number(process.env.CPU_THROTTLE || 0);
        if (rate > 1 && BROWSER === 'chromium') {
            context.on('page', async (page) => {
                const cdp = await context.newCDPSession(page);
                await cdp.send('Emulation.setCPUThrottlingRate', { rate });
            });
        }
        // RELAY_DELAY=1200: each HTTP relay sync request waits this long first (a slow server).
        const delay = Number(process.env.RELAY_DELAY || 0);
        if (delay > 0) {
            await context.route('**/multiplayer/relay/sync**', async (route) => {
                await new Promise((resolve) => setTimeout(resolve, delay));
                await route.continue();
            });
        }
        return context;
    };
    return browser;
}

/**
 * Moves the caret to the start or the end of the focused field. The Home and End keys do not do that
 * in every browser (Firefox on macOS scrolls the page instead).
 */
export function caretTo(page, where) {
    return page.evaluate((toStart) => {
        const el = document.activeElement;
        if (el && 'setSelectionRange' in el && typeof el.value === 'string') {
            const at = toStart ? 0 : el.value.length;
            el.setSelectionRange(at, at);
            return;
        }
        const root = el?.closest?.('[contenteditable="true"]') ?? el;
        if (!root) return;
        // The start or end of the current block in a rich text editor, as Home and End do.
        const selection = getSelection();
        const block = selection.anchorNode?.parentElement?.closest('p, li, h1, h2, h3, h4, h5, h6, td, th, blockquote') ?? root;
        const range = document.createRange();
        range.selectNodeContents(block);
        range.collapse(toStart);
        selection.removeAllRanges();
        selection.addRange(range);
    }, where === 'start');
}
