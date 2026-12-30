// The wait of an empty CKEditor field that this client may not fill (awareness.mayFill): it waits for
// the field's content from the room, or until this client may fill it (it became the leader).

// How often a waiting field asks again if this client may fill it now.
const FILL_CHECK = 250;

/**
 * Waits until an empty Yjs fragment gets content from the room, or until mayFill() is true. Calls
 * done(fill) once: fill is true when this client fills the field itself. Returns a function that stops
 * the wait.
 */
export function waitToFill(fragment, mayFill, done) {
    let stopped = false;
    const stop = () => {
        if (stopped) return;
        stopped = true;
        clearInterval(timer);
        fragment.unobserveDeep(onChange);
    };
    const finish = (fill) => {
        stop();
        done(fill);
    };
    const onChange = () => {
        if (fragment.length > 0) finish(false);
    };
    const timer = setInterval(() => {
        if (mayFill()) finish(true);
    }, FILL_CHECK);
    fragment.observeDeep(onChange);
    return stop;
}
