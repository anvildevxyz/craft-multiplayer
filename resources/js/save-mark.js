// The mark of the page's own save: the request header ROOM_HEADER with the name of the page's room.
//
// A "Save" of the page in a room stores the room's state. A slideout on another page sends the same
// save without that state. So the page in the room marks its own save, and the server takes only a
// marked save of a current member as the room's save (SaveListener::fromRoom()); each other save is an
// outside change.
//
// Craft sends the save of an edit page as an Inertia visit (the form's submit): "Save" and Ctrl/Cmd+S,
// the save menu ("Save and continue editing", "Save and add another"), "Apply draft" and "Create entry".
// A slideout sends its save through Craft's HTTP client, not through Inertia, so it never has the mark.

export const ROOM_HEADER = 'X-Multiplayer-Room';

/**
 * Adds the header to an Inertia visit that is not a GET. It changes the visit's own `headers` object:
 * Inertia makes the request from it after the `before` event. True when the visit has the mark.
 */
export function markVisit(visit, room) {
    if (!room || !visit || typeof visit !== 'object') return false;
    if (String(visit.method ?? 'get').toLowerCase() === 'get') return false;
    if (!visit.headers || typeof visit.headers !== 'object') visit.headers = {};
    visit.headers[ROOM_HEADER] = room;
    return true;
}

/**
 * Marks each writing visit of the page while `roomOf()` gives a room (the page has a session). The
 * server reads the header only for a save of the room's element. Returns a function that stops it.
 */
export function markSaves(target, roomOf) {
    const onBefore = (event) => markVisit(event.detail?.visit, roomOf());
    target.addEventListener('inertia:before', onBefore);
    return () => target.removeEventListener('inertia:before', onBefore);
}
