// Translations of the browser texts. Craft sends every translation category to the control panel in
// the page props (`craft.general.translations`); the plugin's texts are in the category `multiplayer`
// (lang/<locale>/multiplayer.php). Without a translation, the English text shows.

let cached = null;

function messages() {
    const found =
        history.state?.page?.props?.craft?.general?.translations?.multiplayer ?? window.Craft?.translations?.multiplayer;
    // Craft sends the translations only with the first page (a "once" prop): keep them for later pages.
    if (found && typeof found === 'object') cached = found;
    return cached ?? {};
}

/** A text, cut after n characters with an ellipsis. */
export const clip = (text, n) => (text.length > n ? `${text.slice(0, /[\ud800-\udbff]/.test(text[n - 1]) ? n - 1 : n)}…` : text);

/** Translates a text and fills in its {placeholders}, for example t('Live with {names}', { names }). */
export function t(message, params = {}) {
    const text = messages()[message] ?? message;
    return String(text).replace(/\{(\w+)\}/g, (match, key) => (key in params ? String(params[key]) : match));
}
