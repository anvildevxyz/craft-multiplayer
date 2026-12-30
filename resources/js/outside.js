// The paths of a change from outside the room (the server message `outside`) that a page names in its
// notice and loads from the server (rooms/stored).

const keyOf = (path) => JSON.stringify(path);
const isStatus = (path) => (path.length === 1 && path[0] === 'enabled') || (path.length === 2 && path[0] === 'enabledForSite');

/**
 * The paths of the message that this page has a control for. The server names each changed value, and a
 * form does not have each of them: an asset form without the Alt field has no ['alt'], no form has a
 * control for ['photo'].
 *
 * `formPaths`: the paths of the form binding's controls. `hasBox(path)`: true when the page has another
 * control with this path (a CKEditor field).
 *
 * The status of an element with more than one site: the form has the switch of all sites (['enabled'])
 * and one switch for each site (['enabledForSite', site ID]). The stored value of ['enabled'] is false
 * when the sites differ, and Craft turns each site off when the switch of all sites gets `false`. So
 * the page loads the switches of the sites, all of them, and never ['enabled']: Craft sets the switch of
 * all sites from them.
 */
export function outsidePaths(paths, formPaths, hasBox = () => false) {
    const known = new Set(formPaths.map(keyOf));
    const sites = formPaths.filter((path) => path.length === 2 && path[0] === 'enabledForSite');
    const out = new Map();
    for (const path of Array.isArray(paths) ? paths : []) {
        if (!Array.isArray(path) || !path.length) continue;
        if (sites.length && isStatus(path)) {
            for (const site of sites) out.set(keyOf(site), site);
        } else if (known.has(keyOf(path)) || hasBox(path)) {
            out.set(keyOf(path), path);
        }
    }
    return [...out.values()];
}
