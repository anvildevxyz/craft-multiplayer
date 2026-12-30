// The rooms that this page does not join (cp.js):
//
// - The room of a shared draft that was applied: the draft does not exist any more.
// - The room where live editing stopped (the server revoked or removed the user, a moderator ended the
//   session, the room is full, the room started again without this page). The notice says "Reload the
//   page", but the control panel is an Inertia app: a visit to another page and back is a new page for
//   the user. So this room stays closed only until the page shows another room, or no room.

export function createClosedRooms() {
    const appliedRooms = new Set();
    let stopped = null;
    return {
        /** The shared draft of this room was applied. */
        apply: (room) => appliedRooms.add(room),
        applied: (room) => appliedRooms.has(room),
        /** Live editing stopped in this room. */
        stop(room) {
            stopped = room;
        },
        /** The page shows this room now (null: a page without a room). True: the page must not join it. */
        visit(room) {
            if (stopped !== room) stopped = null;
            return room !== null && (stopped === room || appliedRooms.has(room));
        },
    };
}
