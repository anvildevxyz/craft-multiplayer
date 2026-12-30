// The plugin's own drawing in the page: presence layers, marks, carets, the bar, the notices, the
// follow mode indicator, the hidden copy that measures text, the author name and notes, the claim
// controls, and the comment highlights, boxes and markers. cp.js scans the forms again after a DOM
// change; a change of these alone does not need a scan.

/** The elements that the plugin draws. Each one has one of these classes. */
const OWN_OVERLAYS = '.mp-page-layer, .mp-layer, .mp-author-layer, .mp-comment-layer, .mp-comment-add, .mp-comment-box, .mp-comment-quote, .mp-comment-markers, .mp-comment-pop, .mp-mirror, .mp-bar, .mp-notices, .mp-follow, .mp-author-tip, .mp-author-note, .mp-claim';

const isOwn = (node) => node.nodeType === 1 && node.matches(OWN_OVERLAYS);

/** True when a MutationObserver record changed only the plugin's own drawing. */
export function isOwnChange(record) {
    const target = record.target;
    if (target?.nodeType === 1 && target.closest(OWN_OVERLAYS)) return true;
    const nodes = [...record.addedNodes, ...record.removedNodes];
    return nodes.length > 0 && nodes.every(isOwn);
}

/** True when a list of MutationObserver records has a change outside the plugin's own drawing. */
export const needsScan = (records) => !records.every(isOwnChange);
