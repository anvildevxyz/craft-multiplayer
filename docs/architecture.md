# Architecture

This page is the maintainers' reference of the plugin's mechanisms. [CONTEXT.md](../CONTEXT.md) defines the words.

## How it works

### Scripts and pages

- `src/Multiplayer.php` registers `resources/dist/cp.js` in `$scripts`. Craft prints it on every CP page (`app.blade.php`). It is a small loader (`resources/js/loader.js`): on an element edit page, also after an Inertia visit, it loads `cp-main.js` (`$publishables`: published next to it, not printed). The dashboard and settings pages load only the loader.
- On an entry index page (the Inertia component `content/Index`), the loader loads `cp-index.js` (`resources/js/index-presence.js`, also in `$publishables`): the entry index presence. It reads the IDs of the rows from Craft's `data-index-id` attribute, and draws the avatars of each entry's users in its title cell. A `MutationObserver` draws them again when Vue draws the rows again, and asks the server again when the rows change.
- The main script loads `cp-echo.js` (also in `$publishables`) only for the `echo` and `auto` transports, before it connects; a page on the HTTP relay, or with co-editing off, does not load it.
- The CP is an Inertia app. `history.state.page.props` gives `elementId`, `canonicalId`, `draftId`, `siteId`, `isProvisionalDraft`, `craft.currentUser.id`, `craft.actionUrl` and `craft.csrfTokenValue`.
- On an edit page, each `.ck-editor__editable` in `#content-main` is bound to `doc.getXmlFragment(<field path>)`. The field path comes from the closest `data-ui-control-path`, for example `fields.richBody`.
- A `MutationObserver` finds editors that appear later. When the page changes to a different room, the session ends and all bindings are destroyed.

### Rooms

On an element edit page (`editPageProps()` in `resources/js/page.js`), the script starts a session with one `Y.Doc` in one room.

There are four kinds of room (`Rooms::kinds()`; the config answer gives the table to the script). [CONTEXT.md](../CONTEXT.md#rooms-and-members) says how each kind saves:

| Kind | Room name |
|---|---|
| Shared draft (a draft that is not provisional) | `multiplayer.draft.{draftId}.{siteId}` |
| Live entry, also when the page shows the user's own provisional draft of it | `multiplayer.entry.{entryId}.{siteId}` |
| Asset | `multiplayer.asset.{assetId}.{siteId}` |
| User account | `multiplayer.user.{userId}.1` |

These pages get no room:

- Revisions, static pages (`isStatic`) and other element types.
- An entry out of the [co-edit scope](configuration.md#co-edit-scope) (`multiplayer.inScope` in the page props).
- A read-only page, except for a user who may watch (`multiplayer.watch` in the page props). That user joins as a watcher (see [The watch role](permissions.md#the-watch-role)).

### Transport

Code: `resources/js/transport.js`, `resources/js/channels.js`, `resources/js/outbox.js`.

Yjs updates go between browsers as whispers (client events). The server never reads them. So the join check is the only access control: every member can send edits that the others then autosave (see [Join rule](permissions.md#join-rule)).

Every client autosaves, as without the plugin. Each holds the merged state, so Craft's autosave posts merged HTML.

#### Config and channels

- `GET actions/multiplayer/config` tells the browser which channel to use (`src/Http/ConfigController.php`), and gives the Echo options (public key and host only) or the poll intervals.
- A failed config request (an HTTP error, a network error) is not kept: the page tries again after 5 s, then after 10, 20, 40 and at most 60 s. An answer with `enabled: false` is kept.
- `channels.js` gives the transport one interface for both channels: the handlers `here`, `joining`, `leaving`, `message`, `server`, `revoked`, `kept`, `state`, `error`, and the channel's `send`, `idle`, `onDrain`, `rejoin`, `leave`, `chunk`, `mode`, `fallback` and `membersUnknown` (see the comment at the top of `channels.js`).

#### WebSocket

- The room is a presence channel: `presence-multiplayer.{kind}.{id}.{siteId}`, where the kind is `draft`, `entry`, `asset` or `user`.
- `POST actions/multiplayer/auth` authorizes the join (`src/Http/AuthController.php`, `src/Rooms/Rooms.php`) on Craft's auth guard.
- An outbox (`outbox.js`) holds the client event rate limit with a sliding one-second window. While it holds messages back, the transport keeps merging Yjs updates into one message, and an awareness state replaces the one that waits.
- The server checks a WebSocket member only when they subscribe, so each page also sends `POST actions/multiplayer/rooms/keep` every 30 minutes (`src/Http/KeepController.php`): the join rule runs again and renews the room's write-lock mark and the member's room list (both expire 12 hours after a join). The request says the protected fields of the page's own presence data from its join (`protected`), so that the server can compare them with the user's fields now. A 403 stops live editing.
- The page's WebSocket closes 10 s after its last room left: an Inertia visit to the next edit page uses the same connection.

#### Fallback bridge

- With the `auto` transport, `fallbackChannel()` in `channels.js` starts on the WebSocket and opens the relay instead when Pusher reports `unavailable` or `failed`, or when it is not connected after 8 s.
- `RelayController::sync()` forwards the messages of a relay member (not of a mirror) through `RoomMessages::forward()`.
- On the WebSocket page, `relayBridge()` adds the relay members to the member list, so the transport waits for their state when it joins, and copies its messages into the relay (`mirror: true` on the join).
- A relay member that sent nothing for 60 s leaves the member list (each one on its own), and the mirror stops when no relay member is left.
- A relay page does not know the WebSocket members until their mirrors join, so it never seeds before it has waited for an answer (`membersUnknown`).

#### Exit

A WebSocket page that leaves also sends its updates (`upd`) of the last 1.5 s, at most 60 000 characters, in one `keepalive` request (`POST actions/multiplayer/rooms/exit`, `src/Http/ExitController.php`), and the server forwards them. The browser can drop a WebSocket message that is still in the socket's buffer when the page unloads. A member that got the message on the WebSocket ignores the copy: Yjs applies an update once.

#### HTTP relay

- `POST actions/multiplayer/relay/join`, `relay/sync` (send and poll in one request) and `relay/leave` (`src/Http/RelayController.php`, `src/Relay/Relay.php`).
- The join runs the same `Rooms` check. A connection belongs to the user who joined with it, and the check runs again every 5 minutes.
- A connection that does not poll for 20 s leaves the room. With a long `pollQuiet`, this time is 2 × `pollQuiet` + 10 s: a hidden tab polls every 2 × `pollQuiet`.
- A member that missed messages (expired batches) gets a reset and syncs the full state again.
- A page that leaves sends its last messages with the leave, also the messages of a sync request that is still on its way. A join that completes after the page left leaves at once.

#### Messages

A member sends these messages to the room. Each has the type `t` and the sender's Yjs client ID `c`:

| Type | What it is |
|---|---|
| `hello` | A client asks for the room's state, with its state vector. With `j`: a new client |
| `sync` | An answer: the missing update and the sender's state vector |
| `upd` | A Yjs update of the document |
| `aw` | The awareness state of a client (see [Awareness](#awareness)) |
| `beat` | The number of the sender's last update, 2 s after it stops |
| `pull` | A client asks one sender for the difference to its state |
| `need` | A client asks the sender of a multi-part message for the missing parts |
| `seeded` | An editor filled a room that has watchers: each watcher starts its session again |

The server messages come only from the server (`SERVER_TYPES` in `transport.js`): `saved`, `applied`, `discarded`, `outside`, `revoked`, `ended`, `removed`, `claim-ended`, `comments`. The local types come only from the page's own transport (`LOCAL_TYPES`): `leaving`, `rejected`, `full`, `reseed`, `restarted`, `settled`. A page drops a member's message with a server type or a local type.

- **Batches and parts:** local updates are merged and sent every 40 ms. Messages over 6000 base64 characters go in parts on WebSocket, because Reverb and Pusher refuse client events over 10 KB (200 000 on the HTTP relay).
- **Gaps:** if a message is lost, Yjs holds every later update that depends on it. Every 2 s the transport looks for such held updates; if they are still there at the next check, it says `hello` again, and the others send what is missing.
- **Lost messages:** on a server that drops some messages (a rate limit, a short disconnect), three repairs work together.
  - A multi-part message whose parts stop arriving: the receiver asks the sender for the missing parts (`need`).
  - An update after a lost one: Yjs holds it, and the gap check asks again (see "Gaps" above).
  - A lost last update before a pause: each member numbers its updates and says its last number 2 s after it stops (`beat`); a member that misses a number asks that sender for the difference (`pull`). An answer (`sync`) says the sender's number, so a new member knows it; a member that gets a beat from a sender whose number it does not know asks one time. An idle room sends no beats.
- **Repeated questions:** a member answers the same question of one client (a `pull`, a `need` for one message, a hello of a ready client) at most once a second (`ASK_COOLDOWN` in `transport.js`): each answer can be the full state in many parts, and it goes through the outbox before the member's own edits. An honest client asks again after 1.5 s at the earliest.
  The hello of a member that came back (`back`) has no cooldown: the answer to the hello before can be lost with the connection, so each reconnect gets its answer.
- **Even spacing:** with a rate limit, the outbox sends one message every window / limit ms (125 ms at 8 a second), not 8 at once. Reverb and Pusher count in fixed one-second windows, and a burst near the end of one window plus the next burst can go over the limit.
  A hidden tab runs its timers late (once a second, later once a minute). A run that is late also sends the messages of the lost time, at most half the limit at once (4 at 8 a second): a hidden member that answers a new member with a state in many parts sends 4 parts a second, not 1.

#### Join and seed

- A new client whispers `hello` with its state vector. One ready member answers with `sync`: the missing update and its own state vector, so the new client can send back what it misses.
- After a reconnect, a client says `hello` without `j`: each member sends what the client lacks, and a member that lacks something of the client (edits made offline) answers too, also with an empty update, so that the client sends those edits at once. When both states are equal, no member answers.
- The ready members rank themselves by client ID: the first answers at once, the others only if no answer came after 0.7 s each.
- Without an answer in 1.5 s, and with no other user in the room, the client is first in the room ("seed").
- When other users are in the room but nothing arrives from them, the client waits up to 12 s (`SILENT_WAIT`) before it decides that they are gone and seeds.
- If two clients join at the same time, the lower Yjs client ID seeds.
- A client never seeds while a ready member of another user is known: a large state can take seconds to arrive, and a second seed would double the content. It asks again every 3 s.

#### Slow pages on the HTTP relay

- The member list has users, so it does not show a second tab of the client's own user, and a hidden tab polls only every 2 × `pollQuiet` (3 s).
- The answers of `relay/join` and `relay/peek` thus have `others`: the number of the other relay connections that can answer (no mirror, no watcher, no revoked user), and the seconds since the newest request of one of them (`Relay::others()`).
- When the newest request is not older than 2 × `pollQuiet` + 5 s, the channel gives the transport `{ clients, wait }` with `here` (`slowPages()` in `channels.js`): `wait` is 3 × `pollQuiet` + 4 s, the time of the hidden tab's next poll, its request with the answer and the client's own next poll.
- The client then does not seed for 12 s or for `wait`, when that is more, while fewer new members said hello than `clients`: one of those pages can be ready.
- After that time the page is gone (a closed laptop: its connection stays for 20 s), and the client seeds. The presence bar says "Connecting…" during the wait.
- An older newest request means that no page polls any more: the client does not wait.

#### Tabs and other pages of the same user

On the WebSocket, a presence channel lists users, and the server cannot name the connections of a user (the Pusher protocol gives users). Two sources name such a page to the client, and both use the same wait as the relay's `others` (12 s from the client's first hello, or the relay's `wait` when that is more; the times do not add up).

**Tabs of one browser.**

- The pages of one browser share a `BroadcastChannel` for each room (`multiplayer:{room}`, `tabs.js`): a new page asks `who` when it starts its join, at the same time as it opens its channel, so the join is not slower.
- A page that can give the room's state answers `here`, and it also says `here` when it becomes ready; it says `bye` when it leaves the room, when the page goes away (`pagehide`) and when the browser freezes it.
- A page says `here` only when it answers a hello: no watcher, no page that works alone.
- While the client knows such a page, it does not seed in that wait.
- A tab that crashed says no `bye`: the wait ends after its time.
- A browser without `BroadcastChannel` has only the second source.

**A message of a ready client.**

- A message of a ready client (an `upd`, a `sync`, a beat, a message with `r: 1` such as an awareness state) proves that a ready page is in the room, also when the member list shows no other user (a tab of the same user in another browser): the client then does not seed in that wait either.
- A late message of a page that left thus holds a new page for 12 s at most.
- A page in another browser that sends nothing before the client's 1.5 s end is not known: see [Limitations](limitations.md).

#### Room ID

The seed makes a room ID (its time and a random part), and each member takes it with the room's state. A ready client sends it in `hello`, `sync` and `upd` (`rid`).

A room that all members left and that a new seed filled again has a new room ID: a page that comes back with the document of the room before (its laptop slept, its network stopped) holds the same content in other Yjs items, and a merge would put the content in twice.

So a ready client checks the room ID of each `hello`, `sync` and `upd` (`sameRoom()` in `transport.js`). When it is another one, the client drops the message, and one of the two pages leaves the room. Both pages decide the same from the message:

- A watcher always leaves for the room of an editor (it starts its session again), and no page leaves for a watcher.
- Of two editors, the page that came back leaves: its channel joined again, and it does not know yet if its room is still the room (`back`). It waits 5 s before it leaves (`BACK_WAIT`). In that time, a member of its own room that did not leave can answer its hello: then its room is the room. When no member says another room ID in that time, its room is the room too. Until then it gives its state to no new member.
- When both pages came back, or neither did, the page of the newer room leaves.
- The page that leaves shows the notice "The live session started again without this page" (the `restarted` listener in `cp.js`). The other page sends an empty `sync` with its room ID, at most every 4 s for each client.
- A message without a room ID gets no check. A room ID in another message type, or in another format, counts as none. A client that said the room ID of this page before cannot be in another room: its other room ID is ignored.
- A client that is not ready keeps each `upd` until the room's state (`sync`) is there: only then does it know its room ID, and it drops the updates of another room.
- The HTTP relay keeps the messages that wait when a connection timed out. They go out before the hello of the new connection, so the transport marks them with `back` (`kept`).

#### Who fills a field

A binding fills an empty Yjs field from its editor. One rule decides which client may do that, for CKEditor fields and form fields (`awareness.mayFill(scope, { atJoin, mayLead })`, `session.fills()` in `cp.js`):

- A field that is on the page when the client becomes ready (at the join): only the seed fills it. If the seed's content does not come in 5 s (`JOIN_FALLBACK`: the seed left, or its form lacks the field), the page leader fills it, and from then on the seed does not fill it.
- A field that appears later (a new Matrix block, a field that a condition shows, a field in a slideout): only the leader of the field's scope fills it. The leader here is the leader among the members who may change the field (protected fields, see [Permissions](permissions.md)). A member with the field protected never fills it; when the seed has it protected, the leader among the others fills it after the 5 s.
- The other clients lock an empty CKEditor field (read-only mode) until its content arrives, or until they become the leader of its scope and may fill it (`waitToFill()` in `fill.js` asks every 250 ms). There is no fixed timeout after which every client fills it: one client fills each field, once. When the leader leaves while a field waits, the new leader fills it. A member that is not ready yet (it still waits for the room's state) is not a leader.

### Card lists in a live entry

Code: `src/Rooms/CardLists.php`, `POST actions/multiplayer/cards/adopt`.

Craft loads a card list (Matrix cards view, Addresses) from the server, for the list's owner. In a live entry, each member's list belongs to their own provisional draft: a card that A adds belongs only to A's draft, and B's list cannot show it. So when B gets a new list from the room, B's browser first asks the server to give B's draft the same list, then reloads it.

- The server changes the ownership rows (`elements_owners`) as Craft's own nested element actions do: a new card gets a row, a reorder updates `sortOrder`, and a card that leaves the list loses its row, or is deleted when B's draft is its primary owner (as Craft's delete action does).
- Checks: the user is a co-editor; the owner is the user's own provisional draft of the entry (or the entry, and then the server makes the user's provisional draft first, under Craft's own lock for it and only with the `createDrafts` and `save` abilities, never changing the entry itself; when the lock stays busy for 5 s, the server makes no draft and answers 409, and the page keeps its list); the field is a Matrix or Addresses field of the owner's layout; and each ID is a card of that field that the entry owns, or a provisional draft of it that the user may view (another user's draft needs "view other users' drafts"). Other IDs are dropped. Cards in the trash are ignored.
- A card that leaves the list is deleted only when the user may delete it. The changes run under the same locks as Craft's own reorder, in the same order. 120 card requests a minute for each user.
- Each site has its own room, and the server reads and changes only the cards that exist in the room's site. A Matrix field that does not propagate to all sites (for example "Only save entries to the site they were created in") keeps the cards of the other sites with their rows, order and primary owner. Addresses are not localized: they belong to every site's list.
- **The room's list is one value, and the last list wins.** Two rules of the page (`resources/js/form-cards.js`) keep a card that another list does not have.
  1. A member who opens the entry after another member added a card gets no provisional draft, so the page shows the entry's own list and not the room's. At that member's first change of the list, the page sends the room's list with its own changes (`withChanges()`: its new cards, a changed copy in the place of its card, without the cards that it removed), and gives its draft that list.
  2. A card that the page added goes back into a room list that lacks it (`withKept()`), for 15 s after the page sent it or until a list of another member has it: the list of a member who added a card at the same time then gets both cards. After that, a list without the card is a delete.

  A list also names the cards that its sender took out (`gone`: a deleted card, or a card that its changed copy replaced). A card that a list names as gone does not go back: its sender had the card, so the list is not from the same time.
- **Discard:** when B clicks "Discard changes", Craft deletes B's draft and the cards that it primarily owns. A card that another member's draft still uses gets that draft (or the entry) as its new primary owner first (`src/Rooms/DraftCards.php`), so it stays in A's list. Then B's page loads the saved entry and sends its values to the room, so the room holds the saved values again, and the others get a notice ("B discarded the unsaved changes"). `tests/e2e/discard.mjs` (`npm run e2e:discard`) tests it.
- The browser calls the server only when the room's IDs differ from its own. Opening an entry never makes a provisional draft.
- When the server made the draft, the page loads its props again (Inertia `reload`, state kept), so the cards view lists the draft's cards.
- A card's content that a member saves in a slideout goes, as Craft does it, into a changed copy of the card that belongs to the member's draft. The room's list then has the copy's ID, so all members' drafts get it.

### Nested entries in CKEditor

Code: `src/Rooms/RichTextEntries.php`.

A CKEditor field with the "create entry" button holds nested entries as `<craft-entry data-entry-id="…">` tags. The binding syncs the widget (`craftEntryModel`, with its `entryId`) like any other model element, so every member sees the same entry, and moves and deletes arrive. The entry's own content is a separate element: a member edits it in a slideout, and Craft saves it there.

In a shared draft, every member autosaves into the same draft, which owns the entry. In a live entry, each member has their own provisional draft, and two things need help:

- **Ownership:** A's new entry belongs to A's draft. When B's draft saves the room's HTML, Craft's CKEditor field would copy the entry into B's draft and change the ID in the HTML: every member's next autosave would copy it again. So before a member's provisional draft saves, `RichTextEntries` gives it an ownership row (`elements_owners`) for each entry in its CKEditor HTML that another provisional draft of the same entry owns through that field. Craft then sees the entry as the draft's own and makes no copy. Only members of the live entry's room get this, and only for entries of a sibling provisional draft that the member may view (their own, or another user's with "view other users' drafts"), as for card lists.
- **Save:** when a member saves, Craft copies the draft's own nested entries into the live entry with new IDs and deletes the originals with the draft. `SaveListener::nestedDuplicated()` records Craft's map of old to new IDs (`NestedElementsDuplicated`), and the `saved` message carries it as `ids`. Every member's page then sets the new `entryId` in its CKEditor models (`remapEntries()` in `cp.js`). They all write the same values, so it works also when the user who saved leaves the page at once.

`tests/e2e/cke-entries.mjs` (`tests/run.sh ckentries`) tests add, edit in a slideout, move, save and delete, in a live entry and in a shared draft.

### Saves and the publish flow

Code: `src/Rooms/SaveListener.php`, `src/Rooms/RoomMessages.php`.

- **Which message:** when a member of a live entry's room saves the entry from their page in the room (they apply their own provisional draft, and the request has the [save mark](#the-save-mark)), the server sends `saved` to the entry's room. Each other save (a console command, a queue job, a user who is not in the room, a member's save from another place such as a slideout, "Apply draft" of a shared draft) sends only `outside`: it did not store the members' changes, and a rebase would delete their unsaved cards.
- **applied:** when a shared draft is applied, the server sends `applied` to the draft's room of each site.
- **When:** the message goes out after the database commit and after the response (Laravel's `defer()`), so a slow or unreachable broadcaster never makes a save slower. A failure is only logged.
- **Which elements:** only elements that had a room in the last 12 hours get messages (`ActiveRooms`, one cache read), so imports and propagated saves on many sites send no broadcasts. A nested entry gets messages only when it had a room of its own (see [Nested entries on their own edit page](#nested-entries-on-their-own-edit-page)).
- **Members cannot fake these messages.** On WebSocket they are the server event `multiplayer.server`: client events must start with `client-`. In the HTTP relay they come in their own list (`server`), and the relay refuses a member's message of these types. The browser takes `saved` and `applied` only from that path. The link in the `applied` notice must be an http(s) URL of the same origin.
- **saved:** Craft gives changed card copies and other members' new cards new IDs when it saves. So each other member's browser calls `POST actions/multiplayer/cards/rebase`: the server gives the member's provisional draft the entry's saved card lists (`CardLists::rebase()`, never makes a draft), and the browser puts those IDs in the room. The member sees "X saved the entry". The user who saved leaves the page; their page holds remote card lists for 5 s, so it does not ask Craft for the layout of the applied (deleted) draft.
- **The rebase rule.** The save sees only the saver's draft. So the `saved` message carries, for each card field, the cards that the save replaced (`cards`: field ID → old ID → new ID, from Craft's `NestedElementsDuplicated`). A card that keeps its ID is not in the list. The rebase deletes only the replaced cards from the member's draft. The member's own cards that the save did not see (added, or changed in a slideout, after the save read the drafts) stay:
  - A changed copy of a saved card takes the place of that card.
  - Another kept card goes after the card that was before it on the member's page, or after that card's new ID. A kept card at the top stays at the top. When the card before it is gone, the kept card goes at the end.
  - The member's page puts its list with the kept cards into the room, and the other members adopt it as usual. Each member puts their own rebased list into the room, and the last one wins. So while the page's rebase runs, remote lists wait, and for 15 s after it, a room list that lacks the member's kept cards gets them back, by the same rule (`withKept()` in `form-cards.js`). A member who deletes such a card in these 15 s sees it again.
  - The page sends its list from before the save (`ids`) for the order. IDs that are not cards of the field (a chip of a relation field in a card) do not count.
  - **Size limit:** Pusher refuses events over 10 KB. When a field's list would make the `saved` message larger than 9000 bytes (`RoomMessages::EVENT_BYTES`), the message has no list for that field. A rebase without a list deletes no card: a card that the save replaced can then stay in the member's draft next to its new copy. This is better than lost work.
  - **Many CKEditor nested entries:** the map `ids` has the same limit. The IDs that do not fit in the first `saved` message go in more `saved` messages, each under 9000 bytes: `{ t: 'saved', part: 1, by, ids }`, `part: 2`, … (`SaveListener::withIds()`). A part has only IDs: no `cards`, no `otherSite`. About 600 IDs fit in one message.
- **applied in the browser:** the session ends, the form becomes `inert` (the draft does not exist any more, so edits would go nowhere), and a notice links to the entry. The page does not join the closed room again. A new page removes `inert`.
- Fields and Matrix inline blocks need nothing: the members' drafts already hold the saved content, and Craft merges the entry's newer values into an outdated draft when it is applied.
- **outside:** a save by somebody who is not a member (`SaveListener::changedOutside()`, see [Changes from outside the room](#changes-from-outside-the-room)). In a console command or a queue job, the messages go out at once after the commit: there is no response to wait for.

### The save mark

Code: `resources/js/save-mark.js`, `SaveListener::storesRoom()`, `SaveListener::fromRoom()`.

A "Save" from the page in the room and a save of the same element from a slideout on another page are the same request for Craft. Only the page in the room has the room's state. So the page script adds the request header `X-Multiplayer-Room: <room name>` to the page's own save, and the server takes a save of the room's live entry, asset or user as the room's save only when all of these are true:

- The header names the room of the saved element (the kind, the element ID and the site).
- The signed-in user is a current member of that room (`Memberships::isCurrent()`).
- For a live entry: the save applies the user's own provisional draft. For an asset or a user: the save comes from the element's own form action.

Each other save is an outside change: a save without the header (a slideout, the API, GraphQL), a header of another room, a past member. A console command and a queue job have no request, so they have no header.

- **How the header gets there.** Craft sends the save of an edit page as an Inertia visit (the submit of the page's form): the "Save" button, Ctrl/Cmd+S, the actions of the save menu ("Save and continue editing", "Save and add another"), "Apply draft" and "Create entry". Inertia sends the event `inertia:before` with the visit before it makes the request, and the page script adds the header to the visit there, for each visit that is not a GET, while the page has a session. A page that left the room (an idle tab, live editing stopped) has no session: its save has no header. A slideout saves through Craft's HTTP client, not through Inertia: its request never has the header. The server reads the header only for a save of the room's element, so the header on other requests of the page (for example "Create a draft") does nothing.
- **The header gives no access and no advantage.** Craft authorizes the save as always. The header only selects the message of a save by a user who is in the room now: `saved` (the members take the save as the room's state) or `outside` (the members load the stored values). The server reads it in one place (`SaveListener::fromRoom()`), and only for that choice. A member who sends the header from another place gets `saved` for their own save, as a "Save" on their page in the room gives it at any time. The room then does not load that change, and its next autosave can overwrite it: the member loses only their own change.
- **A proxy must pass the header.** When a proxy or a web application firewall removes unknown request headers, each "Save" of a member is an outside change for the room (see [Troubleshooting](troubleshooting.md#other-symptoms)).
- **A shared draft has no save mark.** Its members autosave into the draft itself, and Craft sends an autosave through its HTTP client. A save of the shared draft by a current member never sends `outside`, from any page.

### Changes from outside the room

Code: `src/Rooms/SaveListener.php`, `src/Http/StoredController.php`.

The room's state lives in the members' browsers, and their autosave stores it. A change that does not come from a member would be overwritten by the next autosave. This includes a console command, the API, GraphQL, an import such as Feed Me, and a user who edits alone (no co-edit permission, or co-editing turned off). So the server watches the saves of every element that had a room recently:

- A save of the live entry, or of the shared draft, by somebody who is not a member of its room sends `outside` to the room, with the changed paths: the top-level fields (`['fields', handle]`) and the native fields that Craft reports as changed (`SaveListener::NATIVE`: `['title']`, `['slug']`, `['postDate']`, `['expiryDate']`, `['authorIds']`, `['enabled']`, and for a user `['username']`, `['fullName']`, `['email']`, `['photo']`, `['affiliatedSiteId']`).
  - A changed status of one site also gives `['enabledForSite', site ID]`, the path of that site's switch in a form with more than one site.
  - Craft does not track the attributes of an asset: the listener reads the stored alt text before the save of an asset with a room (`SaveListener::saving()`, one query) and compares, for `['alt']`.
  - The entry type is not a path: another entry type is another form.
- **Who is a member:** for a save, a member is a user with a page in the room now: the user joined the room, or a page sent its heartbeat, in the last 45 minutes (`Memberships::isCurrent()`, `RecentJoins::RECENT`), until a moderator ends the session. A save by a past member is an outside change.
- A member's save of the live entry sends `outside` too when it does not apply the member's own provisional draft, or when the request does not come from the page in the room (see [The save mark](#the-save-mark)): a member who saves the entry, the asset or the user from a slideout on another page makes an outside change.
- A web request sends one `outside` after the response, with the paths of all its outside saves. A console command or a queue job sends one for each save. A save that rolls back sends nothing.
- Every member gets a notice that names the user (or "Someone") and the fields. A page names and loads only the paths that it has a control for (`outsidePaths()` in `resources/js/outside.js`): the server names each changed value, and a form does not have each of them (`['alt']` without the Alt field, `['photo']`). When no path is left, the notice says "Check the fields before you save", and the page loads nothing.
- One member (the leader) loads the stored values of these paths (`POST actions/multiplayer/rooms/stored`) and writes them into the form. The endpoint has the values of both forms of the edit page: the field layout and the sidebar (slug, dates, authors, status; `ElementInterface::sidebarUi()`). It gives only the paths that the form has (an asset without the Alt field in its layout has no `alt`). Its bindings send them to the others like an edit, so the next autosave stores the outside change, and the room's edits in other fields stay.
- In a field that the room and the outside save both changed, the outside save wins.
- **The native fields in the form** (the sidebar of an entry). The stored values go in as Craft's own controls have them:
  - **Post Date, Expiry Date:** the whole value `{date, time, timezone}`; each part is a leaf in the room.
  - **Authors:** the element IDs. Craft's control loads the chips of new elements from the server, as for a relation field.
  - **Status with one site:** the switch `['enabled']`.
  - **Status with more than one site:** the form has the switch of all sites (`['enabled']`) and one switch for each site (`['enabledForSite', site ID]`). The stored value of `['enabled']` is `false` when the sites differ, and Craft's form turns each site off when the switch of all sites gets `false`. So for a changed status, the page loads the switch of each site, and never `['enabled']`: Craft's form sets the switch of all sites from them.
  - **Slug:** on an entry whose slug Craft still makes from the title (an unpublished draft with a slug that matches the title), each page makes the slug again at each change of the title. A stored slug is a slug that somebody chose. So each page that gets the `outside` message with `['slug']` ends the generation with the next slug value that it writes, from its own load or from the room in the next 30 s (the control's prop `autoGenerate`, `expectStored()` in `resources/js/form-values.js`). A reload of the page does the same: Craft then finds that the slug does not match the title. The control shows Craft's "Regenerate slug" button.

Changes inside nested elements and resaves are not covered: see [Limitations](limitations.md).

### Nested entries on their own edit page

Code: `src/Rooms/ActiveRooms.php` (the nested mark), `src/Rooms/SaveListener.php`, `src/Rooms/AccessWatcher.php`.

An entry of a Matrix field (or of a CKEditor field) has an edit page of its own (`admin/edit/{id}`), and that page has a room: `multiplayer.entry.{nested entry ID}.{siteId}`. The room is a live entry room. Craft makes the provisional draft of the nested entry itself for an edit on that page, not a draft of the owner, so each member autosaves into a provisional draft of the nested entry, and "Save" applies it.

- **The nested mark.** A join of the room marks the top owner (for the write lock) and the room's own element: the nested entry, or its shared draft (`ActiveRooms::mark()`).
  - A save of an entry saves its Matrix blocks too, so the listener sees a save event for each block. A nested element without the mark gets no message.
  - All nested marks are in one cache key (`multiplayer:active:nested`). The key holds at most 2000 marks: with more, the marks with the oldest write time drop, and the mark of a room with members is written again at their next join or heartbeat (a WebSocket page every 30 minutes, a relay page every 5 minutes).
  - The key is one value, and the listener of a request keeps them for 2 seconds: a save of an entry with N Matrix blocks reads the cache one time for all blocks, with no database query. A site where nobody opened a nested entry on its own page has the same cost: one read of an empty key.
- **saved:** a member of the nested entry's room applies their own provisional draft of the nested entry ("Save" on its page, with the [save mark](#the-save-mark) of the nested entry's room). The room gets `saved`, with the replaced cards (`cards`) and the new IDs of CKEditor nested entries (`ids`) of the nested entry's own fields. The card lists, the rebase and `RichTextEntries` work for the nested entry as for a top-level entry.
- **outside:** each other save of the nested entry sends `outside` with the changed paths: a console command, a user who is not in the room, a slideout of another page, "Apply draft" of a shared draft of the nested entry.
- **A "Save" of the owner's page** applies a provisional draft of the owner. It does not store the state of the nested entry's room. Craft then saves the nested entries that the owner's form posted, and marks each posted field of them as changed, also a field with its old value.
  - So before the save of a nested entry with a room, the listener reads its stored values (`SaveListener::saving()`, one element query, only for a nested element with the mark) and compares: `outside` names only the fields whose serialized value is new, and the members load only those stored values.
  - A save of a nested entry with no new field value and no new attribute value sends nothing: a block that the form posted without a change, or a direct save of the owner that saves each nested entry (PHP code that sets the whole Matrix value).
  - The same rule holds for the copy of the nested entry in another site: its room there gets `saved` with `otherSite` only when a value changed.
  - A restore of a revision of the owner sends `outside` with the fields that the restore changed.
  - The copies of a nested entry in the drafts of its owner (the autosaves of the owner's page) have no mark and send nothing.
- **The owner's room** gets no message for a save of a nested entry, from the nested entry's page or from a slideout of another page: see [Limitations](limitations.md), "Changes from outside the room inside nested elements".
- **applied**, **discarded:** as for a top-level entry: the rooms of a shared draft of the nested entry get `applied`, and the nested entry's room gets `discarded` when a member discards their provisional draft of it.
- **A deleted nested entry.** When Craft deletes the nested entry or its shared draft (also with its owner, or because a save of the owner removed the block), the join rule refuses every member. The server runs the join check for the members of its rooms, and each of them gets `revoked`: the page stops live editing with the notice "Your access to this room changed". The listener decides after the commit of the delete.
- **A replaced nested entry.** A "Save" of the owner's page can replace a card: the saver's draft has the changed copy of the card from another member's draft (the room's card list), and Craft gives that copy a new ID in the owner and deletes the card. The card's content lives on with the new ID (`SaveListener::nestedDuplicated()` has the map). The card's own rooms then get `{ t: 'applied', replaced: true, url, by }`, not `revoked`: the page stops live editing, the form becomes `inert`, and the notice "X saved the entry that has this entry in it. The save replaced this entry, so live editing stopped." links to the edit page of the new card. Text that the members of the card's room did not save stays on their page, but it is not in the new card.
- **Access.** The co-edit scope and the section permission of a nested entry are those of its top owner entry's section, with the nested entry's own entry type and site (`CoEditScope`). The protected fields come from the nested entry's own field layout (`FieldPolicy`). When Craft moves the top owner to another section, the server also checks the members of the rooms of the nested entries below it (`AccessWatcher::entryMoved()`).
- A card list never has the provisional draft of a card: Craft gives such a draft an ownership row to the card's owner (`CardLists::sortOrders()`).

### Write lock

Code: `src/Http/Middleware/EntryWriteLock.php`.

In a room, the members' autosaves start at almost the same moment. When two members' provisional drafts are made together, both copy the entry's nested-element ownership rows, and MySQL can end one request with a deadlock (HTTP 500).

- **The lock:** the plugin adds a middleware to Craft's `craft.cp` group: element write actions of a logged-in user (`EntryWriteLock::ACTIONS`: `elements/save`, `save-nested-element-for-derivative`, `save-draft`, `ensure-draft`, `apply-draft`, `delete-draft`, `delete`, `delete-for-site`, `revert`, `duplicate` and `bulk-duplicate`, `delete-elements/delete`, `matrix/create-entry`, `nested-elements/reorder` and `delete`, and the plugin's card actions) take a cache lock for their root entry (the canonical entry at the top of the owner chain, through Matrix, Content Block and Address owners). Writes to one entry then run one after the other.
- **Bulk actions:** a bulk action (`elements/bulk-duplicate`, `delete-elements/delete`) names a list of elements: the lock is for the root of the first one, which is the root of all of them for the nested entries of one field (a Matrix field in index view). On an index page, the elements with other roots run without the lock.
- **Times:** after 10 s of waiting, the action runs anyway. An action holds the lock for at most 30 s.
- **Errors:** when the cache store fails (the lock or the room marks), the plugin reports the error and the action runs one time without the lock.
- **Active rooms:** the lock runs only for an entry (or asset or user) that had a room in the last 12 hours: each join marks the room's root element (`src/Rooms/ActiveRooms.php`). When no element had a room, a write action costs one cache read and no database query.
- **Routes:** the middleware matches the route's URI pattern (`{cpTrigger}/{actionTrigger}/elements/save-draft`), not the request path.
- **Setting:** the "Entry write lock" setting (`writeLock`) turns the lock off. The lock uses `cacheStore`, which all servers must share.

Race test (`npm run e2e:race`): two users start to type at the same moment on a fresh live entry, 5 or 6 rounds. With the lock, no save request fails with a deadlock.

### Awareness

Code: `resources/js/awareness.js`, `resources/js/presence-ui.js`.

#### States and carets

- Each client whispers `aw` with the selection in the focused field: anchor and head as encoded Yjs relative positions. A relative position stays at the same character while other users edit before it.
- Clients send `aw` on each selection change (after a pause of 60 ms, and every 300 ms while the selection changes all the time), every 15 s as a heartbeat, when a new client says `hello`, and at once when the tab is hidden or shown again (`visibilitychange`). A hidden tab says so in its state (`hidden`). Any message from a client keeps its state: an update, a beat, a sync or an `aw`. A state with no message for 90 s, or of a user who left, is removed. Chrome runs the timers of a tab that is hidden for more than 5 minutes only once a minute, so the expiry is longer than the slowest heartbeat.
- Remote carets and selections are drawn in an overlay layer over each editor (`.mp-layer`). The editor content and model are not changed. Positions come from the CKEditor view (`mapper`, `domConverter`). The name tag of a caret below the first line of the editable fades `LABEL_TIME` (3 s) after the caret came to its place (`labelDelay()` in `awareness.js`: the layer is drawn again on each render, so the time is the tag's `animation-delay`).
- The color of a user comes from the user ID, so all tabs of a user have the same color.
- The name and ID on a caret come from the server, not from the message: Reverb and Pusher add the sender's `user_id` to each client event, and the relay stamps each message with the sender's user ID (`uid`, which a member cannot set). The browser looks the name up in the presence list.

#### Presence bar and notices

- The presence bar is fixed at the bottom right of the window, 16 px from the edges. It goes 8 px above each footer of Craft that it would cover (`barBottom()` in `presence-ui.js`): the strip at the bottom of the window (`.cp-global-footer`: the version, the update dot, the status badges) and the footers of the page and its content (`.cp-page__footer`, `.cp-content__footer`: the Save bar). A footer that ends left of the bar does not move it. The notices stay above the bar. The page measures the footers when the bar draws (a member comes or goes, the state changes) and when the window changes its size.
- The presence bar is a group with the name "Live co-editing". Only its text is a live region (`role="status"`): screen readers announce the state and the names of the others. The dot and the avatars are hidden from assistive technology; the full names are in the text.
- Notices show above the bar, the newest first, each with a close button (a real button: Tab, Enter and Space work). A sticky notice (an outside change, revoked access, an applied draft) stays until the user closes it or the page changes to another room. A notice that is not sticky goes after 8 s (the time starts again when the pointer and the focus left the notice) and never removes a sticky one. A new notice replaces the old one of its kind. The list of the notices is a live region (`role="status"`) that is on the page from the start of the session, so a screen reader reads each new notice. The follow indicator and the locks tell their texts through one hidden live region (`announce()`).
- The presence bar has a menu of user preferences (`createPresenceUi(session, { options })`): a button "Co-editing options" (`aria-expanded`, `aria-controls`) opens a panel of checkboxes in labels. The choices are in local storage, one key for each user (`preferenceOption()` in `resources/js/preferences.js`). "Show other people's carets" off sets `data-mp-carets-hidden` on `<html>`, and one CSS rule hides `.mp-caret` and `.mp-selection` (`showCarets()`); the carets are still drawn, so they show at once when the user turns them on.

#### Follow mode

Code: `createFollow()` and `showPlace()` in `resources/js/follow.js`, the wiring in `followMode()` in `cp.js`. The indicator is part of the presence bar (`setFollowing()`).

- An awareness renderer reads the followed user's state (`stateOfUser()`: a state in a field first, a visible tab first) and its place (`placeOf()`: the scope and the CKEditor field or the control path).
- A new place opens the slideout (a `dblclick` on the card) and the tab (a click on the `role="tab"` whose `aria-controls` is the field's `role="tabpanel"`), and scrolls the caret (`.mp-caret[data-client]`) or the field into the middle of the view. The same place scrolls only when the caret left the view.
- `keydown`, `pointerdown`, `wheel` and `touchmove` (capture phase, not in the bar or the indicator; Escape always) stop it; scroll events do not, because the page's own scroll fires them.

#### Soft locks

Code: `resources/js/locks.js` (FieldLocks).

- Each form scope has a lock controller (`scopeLocks()`), called by `formPresence()`. A focus on a value control (with `softLocks` on, and the field not protected for the user) puts `{ k, sc, kind: 'soft', since }` in the awareness slot `lk` (`awareness.setLocks(scope, list)`), next to the focus `s`.
- A soft lock counts only while the holder's focus is on that control (`holdersOf()`); the oldest lock (`since`) wins, then the lowest client ID. A page does not take a lock that a remote state holds, also before its render shows it.
- The focus in a popup of the field (a listbox, a menu, a dialog, a HUD, a modal) keeps the lock and counts as input.
- On each awareness render, `apply()` makes the controls that other members hold read-only (`setReadOnly(box, 'lock')` in `renderers.js`: a box stays inert while any reason holds it, so the end of a lock does not open a protected field), moves the focus out, and tells a screen reader through the page's live region (`announce()` in `presence-ui.js`; the region is made before the first text, so that a screen reader reads it).
- A member who loses a tie drops its lock. Input in the field (`input`, `change`, `keydown`, `pointerdown`) starts the idle time again; at its end, the lock goes out of `lk`, and the focus stays.

#### Claims

Code: `createLocalClaims()` in `resources/js/locks.js`.

- A claim is `{ k, sc, kind: 'claim', since, until }` in the same `lk` slot, without the focus rule. A timer of the holder ends it at `until`; other pages ignore it `CLAIM_GRACE` (60 s) after `until`.
- An `aw` message with locks has the sender's clock (`ts`); the receiver keeps the difference (`offset`) and reads `until` and the shown start time in its own clock (the tie-break uses the holder's `since`, so that every screen agrees).
- `holdersOf()` ranks a claim before a soft lock, then the older lock, then the lower client ID; `kinds` leaves out the kinds whose setting is off.
- `apply()` also draws the claim control of each value control: a `<button slot="actions">` in the control's `craft-field` (class `.mp-claim`, an own overlay for the form scan). It draws a control again only when its state changes.

#### Author colors

Code: `resources/js/authorship.js`; drawn by `formPresence()` in `form-presence.js` for text inputs and by `editorAuthors()` in `editor-authors.js` for CKEditor fields; marks, hover and notes in `author-view.js`.

- **The author list:** each Yjs item has the client ID of the tab that wrote it. The shared map `authors` has an entry for each client ID: `{ u: user ID, x: clock ranges without an author, m: copies [from, to, client, clock] }`. Each page writes only its own entry.
- **Text without an author:** a local transaction inside `unauthored(fn)` (`ctx.unauthored()`: the fill of a field, stored values), or with the CKEditor bindings' system origin (`SYSTEM_ORIGIN` in `cp.js`: the fill of an empty field, post-fixes, `setData`, new entry IDs), adds its clock range (from the transaction's `beforeState` and `afterState`) to `x`.
- **Moved text:** Yjs cannot move text, so a move writes the text again: in each other local transaction that deletes text, `movedCopies()` finds the new text that is the same as the deleted text (the longest parts, at least three characters; any length with the `NO_AUTHOR` meta, which binding.js sets for a user's batch that only splits, merges or moves blocks, and whose other new text goes into `x`) and adds `[from, to, client, clock]` to `m`. A copy of a copy points at the first original, from the copies that the original's entry has then; one entry write in a microtask covers all of them.
- **Ranges:** `clockAuthors()` gives the authors of a clock range of one client, and `authorRanges()` walks the items of a field's Y.Text and gives `[{ from, to, userId }]`; the ranges of a Y.Text are kept until the text, the authors map or the confirmed users change.
- **Valid entries:** an entry must be a user and a list of integer pairs, and it counts only when its user is the user that the server set for the client in the awareness. The page takes the users on each awareness message (`confirm()`), also with the colors off, and keeps the first user that it saw for each client.
- **Earlier sessions:** the client IDs of the tab's earlier sessions in the room are in session storage (`multiplayer:clients:{room}`) and count as the own user.
- **A new text field:** a text field that the room lacks goes in with its earlier value first (no author), and then the user's change.
- **Marks in text inputs:** the marks are in the scope's page layer (`.mp-author`, measured with the hidden copy of the input, and measured again only when the text, the scroll or the size of the input changes). The hover is a `pointermove` hit test against the marks (only while marks show), which let the pointer through.
- **Notes:** each field with authors gets a hidden note (`.mp-author-note`) in its `aria-describedby`.
- **Setting off:** with the setting off, the session has `NO_AUTHORSHIP`, which writes nothing.
- **Legend:** the legend of the colors is a list in the bar menu (`.mp-bar__legend`, the `legend()` of the menu option in `cp.js`): `people()` gives the users of the confirmed clients, and the menu draws the list when it opens, when the checkbox changes and when the members change.
- **Undo:** `trackUndo()` listens to each CKEditor field's Y.UndoManager: after an undo or a redo, the originals of the restored text have `redone` (the ID of their copy), and the copy's clock range goes into `m` with the original's clock; `clockAuthors()` gives a copy the authors of its original.
- **Marks in CKEditor:** the CKEditor marks are in a layer of their own in the editor's main box (`.mp-author-layer`, under the carets' `.mp-layer`), from `binding.textBlocks()` and `rangeRects()`; an awareness render draws a field again only when its editor's view rendered, the authors changed (`version()`) or the editor's size changed, so a caret move of another member does not measure them again.

#### Anchored comments

Code: `src/Comments/CommentAnchors.php`, `src/Http/CommentsController.php`, `resources/js/comments.js`, `resources/js/comment-anchors.js`.

On the server:

- `POST multiplayer/comments` creates the comment with Craft's `ActivityComments::create()` and stores the anchor in the table `multiplayer_comment_anchors` (commentId: the comment's activity event, elementId: the canonical element, siteId, fieldPath, quote, prefix, suffix), in one database transaction.
- Its request (`CommentRequest`) extends Craft's `ActivityRequest`: the same element lookup (elementId, draftId, siteId), the same view check, and the same subject (the canonical element).
- `POST multiplayer/comments/anchors` lists the anchors of an element, with `found` for the stored text of a `fields.{handle}` path (null for another path). It leaves out the anchors of a field that the field layout hides from the user, and of the fields in it (`FieldPolicy::protectedPaths()`, `FieldPolicy::covers()`), with the layouts of the canonical element and of the page's element (a draft can have another entry type). For a nested entry in a slideout, it leaves out all anchors when a field or tab of an owner hides the field that holds the entry (`CommentAnchors::hiddenPaths()`): their quote and context are the field's text. For the user, such a comment is a normal element comment.
- When a field becomes hidden for a member during a session, the member's page gets new member data (`protected`): at each members event of its room, the page forgets the anchors of the fields that are hidden for its user now (`dropHidden()` in `comments.js`), with their markers, the open comment, the highlight and the quote in the activity list.
- Laravel's TrimStrings would cut the spaces at the ends of the quote and its context: the request puts them back from the raw JSON body before its rules check them.
- Craft deletes a comment with a new activity event (`CommentDeleted`, `rootEventId`: the comment); the listener of the Eloquent event `eloquent.created: ActivityEvent` deletes the anchor. The foreign keys delete an anchor with its comment, element or site.
- The table comes from `database/migrations/Install.php` on install (its `down()` drops it on uninstall).

The quote search:

- In the browser, a field's text is the text of each block that is not empty, joined by "\n" (`editorText()`; an inline image is one character, U+FFFC; the server's `CommentAnchors::textOf()` reads the raw stored HTML in the same way).
- `findAnchor()` looks for the exact quote (the best context where it is more than once; a quote of less than 16 characters counts only with 4 characters of its context around it, `SHORT_CONTEXT`, because the spaces around a word are no proof), then for the text between the last 16 characters of the prefix and the first 16 of the suffix, when it is at least 50 % like the quote (edit distance).
- `CommentAnchors::find()` has the same rules for the stored text, and counts the context in UTF-16 code units as the browser does. It compares at most 20 places after the prefix, each with the nearest suffix after it, and the edit distance stops as soon as the text cannot be like the quote: a text with the context very often costs little time.
- In the browser, one search also stops after `MAX_WORK` steps (4 million cells of the edit distance tables; the first place is always compared), and `locate()` in `comments.js` gives the searches of all anchors about `MAX_WORK` steps in each `SEARCH_WINDOW` (100 ms): an anchor after that is not orphaned, it waits for a later render. A click on a comment does not wait.
- The server's `find()` stops after the same `MAX_WORK` steps, so both give the same result.
- One `comments/anchors` request has `REQUEST_WORK` steps (8 million) for all its searches: an anchor after that gets `found: null`, as an anchor whose field the plugin cannot read (an exact quote costs no steps).
- The request reads the newest `MAX_ANCHORS` (200) anchors of the element in the site, and `POST multiplayer/comments` answers 422 with a `message` when the element has that many (`CommentAnchors::isFull()`): the limits keep the cost of one request fixed.
- A context does not cut a surrogate pair (the server could not read the JSON).

The button, the highlight and the markers:

- The button "Comment" and the box are fixed elements on `document.body`; the box has Craft's `craft-text-expander` with the mentions source of Craft's comment box (`elements/activity/mentions`).
- While the highlight shows, its range is a live range: two Yjs relative positions (`binding.toRelative()`; the end with assoc -1, so that text typed right after it stays out). A render reads the range back (`binding.fromRelative()`).
- When a character at its ends is deleted (`binding.isDeleted()`: a member deleted it, or the binding wrote it again in another block after an Enter), the quote finds the text again and the live range starts again: else text that replaced the first or last word would be outside the range.
- A second click on the shown comment and the note in the activity list use the live range too.
- The highlight is in a layer of its own in the editor's main box (`.mp-comment-layer`), drawn again on each render of the awareness (an editor render, a window resize).
- A click on an element `[data-activity-comment][data-activity-event]` (Craft's comment in the activity list) shows the anchor of that comment ID; each form scan of `cp.js` adds the quote or the orphan note to the comment.
- The markers are buttons in a layer of their own next to the editable (`.mp-comment-markers`, without `aria-hidden`), drawn on each render of the awareness and after each form scan (a tab, a slideout, a field that opens): the place of the first line of the text, next to each other when two are on one line (`markerSlot()`). It reads all the places first and then moves the markers.
- Each anchor has a live range, as the highlight has (`liveRange()`): the quote search runs only when the range is gone, not on each edit, and a load of the anchors keeps it.
- The popover stays below its marker on a render or a scroll, closes with it, and shows the new text after an edit.
- The anchors endpoint gives the author (Craft's label in the comment's data) and the newest text of the comment, rendered with `ActivityComments::render()` (Craft's sanitized HTML; `CommentAnchors::views()`, three queries for all the comments): the popover shows it.

The server message `comments`:

- When Craft creates (`CommentCreated`), edits (`CommentEdited`) or deletes (`CommentDeleted`) an anchored comment, the same listener sends the server message `comments` with the comment's element ID, after the database transaction and after the response, to the rooms that show the element's root element (`Rooms::roomsShowing()`: its room and the rooms of its shared drafts). It sends only when the root had a room recently (`ActiveRooms`), and not for a comment without an anchor. For a draft that was never published, that is its draft room.
- Each page collects the messages for 300 ms and then loads the anchors of those elements again (of every scope when no scope is one of them); an answer of an earlier load is dropped, and a failed load is tried again with the next message.
- The anchors endpoint has its own limit (240 requests a minute for each user, `multiplayer-anchors`), so that the reloads do not use the limit of new comments (60 a minute, as Craft's comment routes).

### Undo

Code: `resources/js/undo.js`.

- CKEditor's `undo` and `redo` commands (buttons and keystrokes) go to a Yjs `UndoManager` for each field. It tracks only this client's binding transactions, so Ctrl/Cmd+Z never reverts another user's text.
- Each step stores the selection as relative positions and restores it.
- Only the local user's own edits are steps. The binding writes other changes with a second origin (`binding.systemOrigin`) that the `UndoManager` does not track: the leader's post-fixes of remote changes, a held post-fix, and batches that CKEditor does not undo (`setData` of a stored value after an outside change, the new nested entry IDs after a save).
- Plain text inputs and textareas that the form binding syncs as text (Title, Plain Text, Email, Markdown, JSON and similar) have their own undo (`textUndo()`). The browser's undo stops working in these inputs after the first remote change, because the binding sets the input's value.
  - So Cmd/Ctrl+Z undoes, and Shift+Cmd/Ctrl+Z and Ctrl+Y redo, the user's own changes only, with a Yjs `UndoManager` for each text.
  - The Edit menu and the context menu do the same while the browser offers them (`beforeinput` with `historyUndo` and `historyRedo`); after a remote change the browser greys them out, so use the keys.
  - Changes closer together than 500 ms are one step, as in CKEditor. The caret and the selection go back to where the step was. A fill of an empty field and a stored value that the binding writes are not steps.
  - An outside change also removes the user's earlier steps of the changed text fields, on every member's page (`clearUndo()` at the server message `outside`): a step from before would bring old text into the stored value. A step that a member makes after the message and before the stored value arrives stays.
  - A read-only field keeps the browser's undo. Inputs that the binding does not sync keep the browser's undo, and value fields (dropdowns, dates, lightswitches) have no undo of their own. The text inputs of a value field (the URL of a Link, a Table cell) are parts of its value: they have no undo of their own either.
  - The managers are destroyed with the form binding.

### Nested content and the leader

Code: `resources/js/binding.js`.

- Every model element maps to a Yjs element. A text container (paragraph, heading) has one `XmlText`. Other elements (block quote, table, row, cell) have element children, to any depth.

#### The leader

CKEditor post-fixers repair the model after a remote change, for example they add a missing table cell. If every client wrote its repair, Yjs would keep all copies, and the table would grow without end (a livelock). So only the **leader** writes repairs of remote changes.

- The leader is the client with the lowest Yjs client ID among the visible clients that this client hears from (`awareness.isLeader()`).
- A hidden tab does not lead while a visible member is there: its timers can run late, and the others would write their own repairs. When all clients are hidden, the lowest client ID leads. A tab that is visible again takes the lead back by the same rule.
- The other members learn of a hidden or shown tab with its next message, so for one message delay two clients (or none) can lead; a structure change in exactly that time can still get two repairs.

#### A member that just joined

- A member that just joined has no state of the others for one round trip, and by the rule it would lead. So it is not settled (`settle()` in `transport.js`) until a state of each other ready client arrived, 5 s at most.
- The server's member list has users, not clients, so the answer to the join (`sync`) names the ready clients that its sender knows (`rc`): the new member waits for the sender's state and for theirs, also when they are tabs of one user or of its own user.
- In that time it does not lead (`leads()` and `fills()` in `cp.js`), and its own states do not say `r: 1`, so the others do not count it. The leader from before goes on in that time.

#### Holds

- Other clients keep the repair local (a **hold**) until the leader's version arrives.
- After each remote change of a held element, the binding compares the held elements with Yjs again: when they are the same, the hold ends at once, and the client writes nothing (`endHoldIfSame()` in `binding.js`; `holdEndsWithLeaderFix` in `npm run test:cases`). The same applies when another change removes the difference: there is nothing to write then.
- A repair that arrives in parts ends the hold with the last part (`holdStaysForPartialFix`).
- The wait is only the limit for a leader that left or whose page does not have the field (`holdEndsByTimer`): at most 2 s when all members are on the WebSocket, and 8 s when the page or a member of the room is on the HTTP relay (`FIX_FALLBACK` in `binding.js`, `FIX_WAIT_RELAY` in `editor-options.js`, `transport.relay()`).
- With `auto`, a page on the WebSocket knows the members who fell back to the relay (the relay bridge): a repair of such a member comes through the relay, so the page waits 8 s while one is in the room. The wait is read when a hold starts.
- The leader can be a member whose page does not have the field (an older page, a layout that does not draw it): then the other members write the repair after their wait. So that they do not all write it at the same moment, each member adds one round trip (300 ms, or 3 s with the relay) for each client of the room with a lower Yjs client ID, for 5 clients at most (`turnOf()` in `editor-options.js`). The repair of the first one arrives before the next one's wait ends, and that member writes nothing (`holdersWriteInTurn` in `npm run test:cases`).
- While a client holds a repair, its own edits still go out at once, but only the elements that the edit changed: their text and attributes, and the child list of an element whose children the edit changed. The child list that differs from Yjs only by the held repair waits, also when the user types in a cell of the row that the repair changes.
- When the user types in the cell that the held repair added, that cell has no place in Yjs: the repair of that row goes out with the text, as the user's edit. The text stays, but the table can get a column too many.

#### Other repairs of the binding

- A merge can leave a table row without cells. CKEditor never makes one, and its table post-fixer fails on it. The binding removes such rows (and empty tables) itself.
- The binding has its own post-fixer: text that CKEditor leaves directly in a container (seen after Backspace below a block quote) is wrapped in a paragraph.
- Last resort: if a remote change still fails in a post-fixer, the binding builds the field again from Yjs. The fuzz test counts these rebuilds.
- A change costs the same in a short and in a long field. Before CKEditor applies an operation, the binding records the elements that it changes (`affectedSelectable`). The write to Yjs, the leader check of a held post-fix and the list marker post-fixer then look only at these elements and their path to the root. A container whose own children did not change is not compared child by child. The full diff stays for the initial state, after a rebuild, for an operation type that the binding does not know, and for `binding.check()`. `npm run bench`: with 600 paragraphs, a keystroke takes the same time as with 20 (about 0.4 ms, CKEditor's own time included).

#### Splits and moved blocks

- A split paragraph (Enter) keeps its Yjs element with one half only, because Yjs cannot move text. `onSplit` in `binding.js` gives it to the second half unless that half is empty: text that another author types at the end at the same time, and their caret, stay at the end. The cost: text that another author types before the split point at the same time moves to the start of the second block. Two splits of one block at the same time each copy the first half: that text is there two times, and a delete in the first half at the same time is lost. `npm run test:cases` checks these cases (`splitSameOffset`, `splitTwoOffsets`, `splitAgainstDelete` record this cost).
- A change that moves a text block (a join of two paragraphs, a block quote around a block, a block in a new place) deletes the block's Yjs element and writes the text again in the new place, because Yjs cannot move text. Text that another author types in that block at the same time arrives in the deleted Yjs text, and Yjs drops it.
  - So the member that moves a block keeps a **forward** for it (`forwards` in `binding.js`, at most 100 for each field): the deleted Yjs text, and relative positions around the copy of its text.
  - When a remote transaction puts new text into a deleted Yjs text with a forward (`afterTransaction`), this member writes the text into the copy, at the same place and with its format, as a write of the system origin with no author. Only this member does it: no other member knows which text the write did not see.
  - The binding sets `keep` on the deleted items of a forward, so that Yjs does not collect them: an item for a collected parent arrives without content.
  - A join is known from CKEditor's merge operation; other moves from a model element that gets a new Yjs element. A forward into a text that moves again goes on to the next copy. A deleted block (no move) has no forward.
  - `npm run test:cases` checks these cases (`mergeAgainst…`, `mergeAndWrapAgainstInsert`, `wrapAgainstInsert`, `unwrapAgainstInsert`, `removeAgainstInsert`). The limits: [Limitations](limitations.md).

### Binding rules

The binding follows these rules. The binding tests (`tests/binding`) check them:

- Map model element instances to Yjs elements. Keep the block name as an attribute (`__name`) so a heading change does not replace the block.
- Diff the model into Yjs on every `change` that has a document operation, including changes that post-fixers make after a remote update. Not only on `change:data`: CKEditor does not count stored selection attributes as data. Use `format()` for attribute-only changes, so concurrent typing survives.
- Do not sync derived attributes (`listItemBold`, `listItemItalic`, other `listItem*` except `listItemId`). Each editor computes them. Do sync `selection:*` on empty blocks, or list-marker classes differ in the saved HTML.
- CKEditor's `ListFormatting` post-fixer updates the marker formatting only for list items that a change touches, so an old value can stay. The binding applies the same rule to every list item after each change, and removes the values from blocks that left a list (`fixListFormatting`). It reads the plugin's `_loadedFormatting` (not public API): after a CKEditor update, run `npm run fuzz:nested`. On a document with 300 list items and 300 paragraphs, this pass adds about 1 ms to a keystroke of about 4 ms.
- Skip events for Yjs blocks that were deleted or replaced; drop them from the mapping.
- Tolerate a block with no name while updates are pending.

### Other fields

Code: `resources/js/fields.js`.

Craft 6 renders an element form with a Vue component, `UiRenderer`. It keeps all values in one tree, addressed by paths such as `['title']` or `['fields', 'subtitle']`, and it exposes `readValue(path)` and `writeValue(path, { value, props })`. `writeValue` updates the input and marks the field for autosave. The binding finds the renderers of the main form and the sidebar in the Vue tree, and uses only that API. So it works for every control that keeps its value in the tree.

`fields.js` holds the binding and one handler for each kind of control (`form-text.js`, `form-values.js`, `form-blocks.js`, `form-cards.js`, and `form-own.js` for the field types of other plugins). `renderers.js` finds the renderers and their controls, `leaves.js` splits values into leaves, and `form-presence.js` draws the field marks and carets.

The binding sorts each control into one of five kinds:

| Kind | Controls | How it syncs |
|---|---|---|
| `text` | `craft:text`, `craft:textarea`, `craft:markdown`: Title, Plain Text, Email, JSON, Markdown, notes | A `Y.Text` per field. A keystroke goes to Yjs as the smallest edit, so two users can type in the same field at the same time. A remote edit moves the local caret with it. Only one member creates the `Y.Text` of a field that the room lacks (`mayCreate()`: the seed at the join, else the leader), in one update with its content: two new `Y.Text`s in the map would leave only one, and the characters in the other would be lost. The edit of another member in such a field waits on the page until the room's text arrives, and goes into it then (`rebaseEdit()`). After 2 s without it (`CREATE_WAIT` in `form-text.js`: the leader's page lacks the field), the member creates the text. The edit waits on when its control leaves the form and comes again (a new renderer), while the control is not alive and during an IME composition, for 3 waits at most. When two members create the text at the same time, one `Y.Text` wins on all pages: the page whose text lost puts its user's edit into the other text. |
| `value` | All other writable controls: Number, Money, Range, Dropdown, Radio Buttons, Button Group, Checkboxes, Multi-select, Country, Lightswitch, Date, Time, Color, Icon, Link, Table, Entries, Users, Assets, slug, author, post date, status | The value is split into leaves (`flatten`/`unflatten`). Each leaf is one key in the Yjs map `form-values`, so two users who change different parts of one value both keep their change: the URL and the label of a Link, the date and the time of a Date, two cells of a Table. Last writer wins only for the same leaf. See the merge rules below. |
| `blocks` | `craft:nested-element-blocks`: Matrix in inline view | The structure is a CRDT (`blocks.js`, map `form-blocks`): one `Y.Map` for each entry with its type, status and a fractional order key. Adds, deletes and moves of different users merge. Another client applies it with `setValues(…, refreshable: true)`; Craft then asks the server for the new layout and draws the new block. The fields inside a block are their own `text` and `value` controls. The member who deletes a block also deletes the texts and the value leaves of its fields from the room (`dropEntry()` in `form-blocks.js`), so that the room's document does not grow with each deleted block. The inputs of a deleted block stay on the other pages until the server sends the new layout: a keystroke in one of them creates no text (`form-text.js`: the control is not alive, or it left the form). The keys of a field that is protected for that member stay (the other members would drop the update), and so do the shared types of CKEditor fields in the block: Yjs cannot delete a top-level type. |
| `cards` | `craft:nested-elements`: Matrix in cards view, Addresses | Each entry is saved on its own (a slideout), so there is no value to sync. A change in the list sends a token; the other clients reload the list with Craft's own `reorderNestedElements` broadcast message. |
| `own` | A field type of another plugin with a binder (`fields.own()`, see [Extending](extending.md#field-types-of-other-plugins)) | The plugin's binder syncs the control with its own shared types in the room (`form-own.js`). The form binding runs the binder for each control and releases it when the control leaves the form. |

Notes:

- **Not synced here:** CKEditor fields (own binding, see [Nested content and the leader](#nested-content-and-the-leader)).
- **Content Block:** it has no value of its own. Its inner fields sync as normal controls.
- **Table:** the table is one `value` control. Craft also draws each cell as a control; the binding finds the presence of a cell through its table.
- **Merge rules for structured values** (Date, Link, Money, Table and other values with parts):
  - Part edits merge: two users who change different parts both keep their change. The same part: the last writer wins.
  - A clear of the whole value, or a replace that changes its kind (empty, an object, a list of rows), wins over a part edit at the same time: the part edit is lost, and the value stays well-formed (a cleared Date stays empty, not a time alone). A value has a generation (`["#gen"]` in its leaves); such a change writes a new one, and the leaves of an older generation do not count. A replace that keeps the kind (a Link that changes from an entry to a URL) merges as part edits.
  - Table rows have stable IDs and an order key each (`["#row", …]`, the order keys of `blocks.js`), apart from their cells, as the Matrix blocks have. The binding finds the IDs of the local rows by a match with the rows before (equal rows keep their ID, a changed row keeps the ID of the row at its place). A row that is equal to a row that left another place is that row, moved: it keeps its ID and gets a new order key. So a move changes one leaf, and an edit that another member makes in the moved row at the same time stays. A row that a member moves and changes in one step is a removed row and a new row. Two rows added at the same time both stay, in the same order on every screen. An edit stays on its row when another user removes a row before it. A row delete wins over a cell edit in that row at the same time, and over a move of that row: a row that has an order key and no cell leaf does not count.
  - The leaves are in the map `form-values`.
  - Two members who fill an empty value at the same time (the first rows of an empty table, the date and the time of an empty Date) both keep their part: a fill is no replace.
- **Props:** only the value of a control goes into the room, never its props. Craft merges every prop of a `writeValue` into the control and draws some props as HTML (the column headings of a Table, the thumbs and cards of a relation field's chips, `props.elements`), so props from another member could run script on the page. The server also makes props for each user (actions such as "Sign in as …" differ). A relation field gets the element IDs from the room, and Craft's control loads the chips of the new elements from the server, for the page's own user. A write of the page's own props (a stored value, a plugin's binder) passes only the props that the control names in `valueProps`.
- **Matrix structure (`blocks.js`):**
  - A move changes only the order key of the moved block (a key between its new neighbors, such as `"i"`, `"r"`, `"ri"`). Two moves of different blocks both stay. Two moves of the same block: the last one wins, and the block is never there twice. A delete removes the block's map, so it wins over a concurrent move or status change.
  - Which blocks moved: the longest run of blocks that are still in model order stays; the others get new keys. A swap of two neighbors ("Move down") does not tell which one moved, so the binding gives the block the user last clicked in as a hint.
  - A client deletes only blocks that it had at its last sync: a block that it does not have yet is a remote add, not a delete. And it does not add a block again that it had and that the model lost: that is a remote delete that it did not apply yet.
- **Matrix timing:** a new block gets its fields only after the server refresh. If a block arrives without fields, the binding builds them from the live leaves of its inner controls in Yjs, and it sends the block value again when its shape changes.
- **Deleted blocks:** after a block is deleted, Craft keeps its controls until the server sends the new layout. A control is used only while the parent of its value exists, or a write would add the deleted entry again.
- **Remote text** is written with `setValue`, not `writeValue`: `writeValue` asks the server for a new layout when the field is reactive, which in a Matrix block would happen on every keystroke.
- **Scopes and slideouts:** each element form on the page is a scope with its own Yjs maps. The main form is the scope `page` (maps `form-values`, `form-text`, `form-structure`). A slideout of a nested entry is the scope `element:{id}` (maps `form-values@element:{id}` and so on), with the element ID from the slideout's edit link. Its CKEditor fields use the fragment `element:{id}|fields.richBody`. Without scopes the paths would collide: the slideout's `['title']` is the same path as the page's.
  - Users who open the same card co-edit it. Each user's autosave goes to their own provisional draft of the card, with the same merged content. "Save" from any of them stores it.
  - A slideout gets a scope only when its element is a card on the page that the page's element owns (`[data-owner-id]`: the shared draft, or in a live entry, the entry or the user's provisional draft; the cards views' current owners count too, because Craft switches them to the new draft before the page props show it). The room's join check covers the element and its nested entries, not other elements: a slideout of a related entry is not co-edited.
  - Awareness sends the open scopes (`o`). The leader of a scope (the same rule as above, among the clients that have the scope open) creates its `Y.Text`s and seeds its CKEditor fields. A client that opens a slideout tells the room at once that it has the scope open. It binds the slideout's fields at once, but it fills the empty ones only after one round trip: 300 ms when all members are on the WebSocket, 3 s when the page or a member of the room is on the HTTP relay (`SCOPE_WAIT`, `scopeWait()` in `editor-options.js`, `awareness.mayFill()`). Two members that open the same slideout at the same time then know of each other, and only the scope's leader fills it. A client that knows no other member does not wait. A client that becomes the leader of a scope later fills the texts that the scope still lacks with its next check. A field mark carries its scope (`sc`), and each scope draws into its own layer; a slideout's layer is above the slideout.
  - A cards view inside a slideout is not synced: its list reload uses Craft's broadcast channel, which knows no scopes.
- **Cards loop guard:** a reload that the room asked for can change the list in small ways (a relative date). Only a change after local activity in the field or in a slideout is sent, so two clients do not reload each other without end.
- **Slug** is a value, not a text: Craft can generate it from the title on every client at the same time, and two equal inserts into a `Y.Text` would double it.
- **Presence:** the field of each user gets an outline in the user's color and a name tag. Text inputs also show the user's caret and selection; a hidden copy of the input with the same styles gives their position. The marks are in one fixed overlay, because Craft's field boxes are web components that do not draw extra children. The overlay is above the page header, so each mark has a `clip-path` that cuts its ring and its name tags at the top and the bottom of the pane that scrolls the field (`markClip()` in `form-presence.js`): a field that is scrolled partly out of the content pane does not draw over the breadcrumb bar or the footer.
- Craft keeps option values base64-encoded in the form (`base64:cmV2aWV3` is `review`). The binding does not decode them; it only copies them.

### Craft draft autosave

The plugin builds on these facts about Craft 6 drafts (Craft 6.0.0-beta.4, two browser sessions in one shared draft):

- **Both users write into the same draft.** `ElementDraftsController::ensure()` returns the draft itself when the opened element is already a draft. Craft makes no provisional draft.
- **Autosave sends only the changed fields:** `POST /admin/actions/elements/save-draft` with `{"fields":{"richBody":"…"},"draftId":2}`. Other fields are not overwritten.
- **Without the plugin, edits of the same field are lost.** When two users edit one field of the draft, the autosave of the second user writes the whole field and removes the first user's text. The second user sees no warning; the first user sees only "This draft has been updated. Reload", while their screen still shows their text.
- **Who writes the final state:** every member autosaves, as without the plugin. Each member holds the merged Yjs state, so each autosave posts merged content. A member that has not received the newest update can write a slightly older state; the next autosave corrects it.

## Craft internals (check after each Craft update)

Craft 6 is a beta. The plugin uses some parts of Craft that are not a public API. `tests/Feature/CompatTest.php` checks all of them on a fresh Craft install:

| What | Used by |
|---|---|
| `elements_owners` rows, `primaryOwnerId` of entries, addresses and content blocks, `drafts.provisional` | `CardLists`, `DraftCards`, `EntryWriteLock` |
| `Drafts::createDraft()`, `Workflows::withContentChangeLock()`, `Releases::lockElements()`, `Elements::touchElementAndOwners()` | `CardLists` (the same calls as Craft's own reorder and delete) |
| Craft's lock key `provisional-draft:{id}:{userId}` | `CardLists::ensureDraft()` |
| Action route patterns `{cpTrigger}/{actionTrigger}/…` of all actions in `EntryWriteLock::ACTIONS` | `EntryWriteLock` |
| Action names `SaveElementController@store`, `SaveUserController` (`__invoke`), `ElementDraftsController@destroy`, and their routes | `SaveListener` (form saves, discarded drafts) |
| `StartSessionWithoutPersistence`, `SendBroadcasts` | `routes/actions.php` (polled routes) |
| Events `ElementSaved`, `ElementSaving`, `ElementDeleted`, `NestedElementsDuplicated`, `DraftApplied` and their properties | `SaveListener`, `RichTextEntries` |
| Events `DraftApplying`, `ElementDeleting` | `DraftCards` |
| `NestedElementManager::duplicateNestedElements()` at a draft apply: the map has every card of the draft, a card that keeps its ID maps to itself, and a changed copy maps to its canonical card; `elements.canonicalId` of a changed copy | `SaveListener` (`cards` in `saved`), `CardLists::rebase()` |
| Events `UserPermissionsSaved`, `UserAssignedToGroups`, `UserGroupPermissionsSaved`, `UserSuspended`, `UserDeactivated`, `UserGroupDeletionApplying`, `ElementDeleted`, `PluginSettingsSaved` (`plugin`), `EntryMovedToSection` (`entry`), `ElementSaved` (the changed attribute `typeId`); `UserPermissions::reset()` | `AccessWatcher` |
| Event `RunningGarbageCollection` | `CacheGarbage` |
| `FieldLayoutCompiler::compile()` | `StoredController` |
| Field layout user and edit conditions, the control paths of nested layouts (`entries.{uid}` in an inline Matrix field) | `FieldPolicy` |
| `ActivityComments::create()`, `ActivityComments::delete()`; `ActivityRequest` (`subject()`, `subjectElement()`, the element lookup of `ElementRequest`); the table `activityevents` (`eventType`, `rootEventId`); a deletion is a `CommentDeleted` event whose `rootEventId` is the comment; the Eloquent event `eloquent.created` of `ActivityEvent` | `CommentsController`, `CommentRequest`, `CommentAnchors`; `ActivityComments::render()` and the `CommentEdited` event for the markers |
| Craft's activity list: a comment is `<article data-activity-event="{id}" data-activity-comment>`; the mentions route `elements/activity/mentions` and the `craft-text-expander` element of its comment box | `resources/js/comments.js` (only the e2e suite `comments` checks it) |
| Event `ElementEditorPayloadResolving` (`element`, `data`: the edit page's props); `Plugin::beforeSaveSettings()` | `CoEditScope` (`multiplayer.inScope`, `multiplayer.denied`, `multiplayer.watch`), `Multiplayer` (the excluded sections and entry types) |
| `Plugins::createPlugin()`, `Plugins::getPluginConfigData()`, `ProjectConfigHelper::unpackAssociativeArrays()`; `PrepareCraftForNextOperation::prepare()` does not refresh plugin settings | `Multiplayer::getSettings()` (copies the settings merge for Octane) |

The UpdateGuard (`resources/js/guard.js`) decodes Yjs updates with `Y.decodeUpdate`, `Y.getItem` and `Y.findRootTypeKey`, and reads `doc.store.pendingStructs` (Yjs 13.6.33): `tests/unit/guard.test.mjs` checks it after a Yjs update.

The browser side depends on the edit page's Inertia props (`elementType`, `canonicalId`, `draftId`, `isProvisionalDraft`, …), the form's `UiRenderer` (`readValue`, `writeValue`, `setValues`), the cards manager and CKEditor 5's model. The e2e suites cover these; run them after each update.
