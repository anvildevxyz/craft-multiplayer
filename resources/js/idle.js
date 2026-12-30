// The idle timeout: a hidden tab leaves the room after the idle time, so that a forgotten tab
// does not keep polling the relay or stay the leader. When the tab shows again, it joins again.
//
// The rule: the clock starts when the tab hides. A visible tab never goes idle. A hidden tab gets no
// local input (keys, clicks, scrolls): the tab must show first, and that wakes it.

/**
 * Watches the tab. `timeout` is the idle time in milliseconds (0: no timeout). `onIdle()` runs when
 * the tab goes idle, `onActive()` when it shows again after that. `doc` is the page's document (a fake
 * in the unit tests).
 *
 * Returns { idle() (true from onIdle to onActive), stop() }.
 */
export function watchIdle({ timeout, onIdle, onActive, doc = document }) {
    let idle = false;
    let timer;

    const fire = () => {
        if (!doc.hidden) return;
        idle = true;
        onIdle();
    };
    const onVisibility = () => {
        clearTimeout(timer);
        if (idle) {
            idle = false;
            onActive();
        }
        if (timeout > 0 && doc.hidden) timer = setTimeout(fire, timeout);
    };

    doc.addEventListener('visibilitychange', onVisibility);
    // A tab that is hidden now (opened in the background) starts its clock at once.
    onVisibility();

    return {
        idle: () => idle,
        stop() {
            clearTimeout(timer);
            doc.removeEventListener('visibilitychange', onVisibility);
        },
    };
}
