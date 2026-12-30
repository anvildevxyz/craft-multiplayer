// What the loader (loader.js) and the main script (cp.js, channels.js) share: the edit page test (the
// loader loads the main script only where the main script could start a room), and the load of a script
// that is published next to them.

/**
 * Loads a script that is published next to the script with the URL `self`, with the same query (Craft's
 * version). Returns a promise of its load: it rejects when the script does not load.
 */
export function loadSibling(self, name) {
    const url = new URL(name, self);
    url.search = new URL(self).search;
    const script = document.createElement('script');
    script.src = url.href;
    const done = new Promise((resolve, reject) => {
        script.onload = resolve;
        script.onerror = reject;
    });
    document.head.append(script);
    return done;
}

/** The Inertia page: from the history state, or from the app element before Inertia starts. */
export function inertiaPage() {
    if (history.state?.page) return history.state.page;
    try {
        return JSON.parse(document.getElementById('app')?.dataset.page ?? 'null');
    } catch {
        return null;
    }
}

/** The props of a page when it is an element edit page that could have a room, else null. */
export function editPageProps(page) {
    if (!page?.component?.endsWith('/Edit')) return null;
    const p = page.props || {};
    if (!p.elementType || p.revisionId || p.isStatic || !p.canonicalId) return null;
    // A read-only page has a room only for a user who may watch: the join rule gives the role.
    if (p.readOnly && p.multiplayer?.watch !== true) return null;
    // An entry out of the scope of co-editing (the settings `sections`, `entryTypes`, `sites`).
    if (p.multiplayer?.inScope === false) return null;
    return p;
}

/** Tells if a page is an entry index (Craft's `content/Index` page), where the entry index presence runs. */
export const isEntryIndex = (page) => page?.component === 'content/Index';

/** A link target only on this control panel's origin, over http(s); else null. */
export function sameOriginUrl(url) {
    try {
        const target = new URL(String(url ?? ''), location.href);
        return /^https?:$/.test(target.protocol) && target.origin === location.origin ? target.href : null;
    } catch {
        return null;
    }
}
