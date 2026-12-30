# Context: the words of this plugin

The words below have one meaning in the code, the comments, the issues and the docs. Use them as they
are defined here. Each entry names the code that owns the term.

## Rooms and members

**Room**: the place where users edit one document together. A room is one presence channel on the
WebSocket (`presence-multiplayer.{kind}.{id}.{siteId}`) or one room of the HTTP relay. The server only
checks the join and passes the messages on; it never reads the document. Owner: `src/Rooms/Rooms.php`
(join check, room names), `src/Rooms/RoomKind.php` (the table of room kinds, `Rooms::kinds()`).

There are four kinds of room:

- **Shared draft**: a draft that is not provisional (`multiplayer.draft.{draftId}.{siteId}`). All
  members autosave into the same draft. "Apply draft" ends the room.
- **Live entry**: the edit page of the entry itself (`multiplayer.entry.{entryId}.{siteId}`). Each
  member autosaves into a provisional draft of their own, and all of these drafts hold the same merged
  content. "Save" stores everyone's work.
- **Asset**: the edit page of an asset (`multiplayer.asset.{assetId}.{siteId}`). Assets have no
  drafts: the member who clicks "Save" stores everyone's changes.
- **User account**: the profile of a user (`multiplayer.user.{userId}.1`). Users are not localized,
  so one room covers all sites. It works as an asset room does.

**Member**: a user in a room. The presence bar shows one avatar for each member. A member's name is
the user's full name, or the username of a user without a full name (`Rooms::member()`): the server
gives it, and every place that names a member uses it. The one exception is the name tag of a
caret: it shows the first name (`short`). A member can have more
than one page (tab) in the room: each page is a **client**, with its own Yjs client ID and awareness
state. A rule that names a Yjs client ID, a hidden tab, a focus or a lock (the seed, the leader, soft
locks, claims) counts each client of a member. Owner: `resources/js/transport.js` (`members()`: one entry
for each user), `src/Relay/Relay.php` (relay members).

**Session**: the time of one page in one room, from the join to the leave. The page script has one
session for the room that the page shows. The user docs say **live session** for a room with its members
("End session for everyone", the Live sessions utility). Owner: `startSession()` and `endSession()` in
`resources/js/cp.js`; the events `multiplayer:session-start` and `multiplayer:session-end`.

**Role**: what a member may do in a room: `edit` (a user who may save the element) or `watch` (see
Watcher). The join rule gives it, and it is in the member's presence data. Owner: `Rooms::access()`,
`Rooms::EDIT`, `Rooms::WATCH`.

**Join rule**: the server's check that a user may be in a room. `Rooms::access()` gives the element and
the role, or null. `Rooms::admit()` runs it for a join and gives the member's data, or the reason of the
refusal: `full` (`Rooms::FULL`, see Editor limit) or `refused` (`Rooms::REFUSED`: no access, or on the
room's revoked list during a removal). A join records the membership, the active room, the recent join
and the member's protected fields, and takes the user off the room's revoked list. `Rooms::keep()` runs
the rule for a page that does not join now (its heartbeat, its check before a join): it records the
same, but never takes a user off the revoked list. Owner: `src/Rooms/Rooms.php`, `src/Http/RoomRequest.php`
(`refused()`: the 403 answer, with `full: true` for a full room).

**Membership**: the server's record that a user joined a room, for 12 hours after the last join (the
newest 50 rooms of a user). The server uses it to tell the rooms when the user's access changes, and to
know if a save comes from a member. For a save, only a **current member** counts: the last join or
heartbeat was in the last 45 minutes (`isCurrent()`); a **past member**'s save is an outside change. It
ends when the server expels the user, or when a full room refuses the user. Owner:
`src/Rooms/Memberships.php`.

**Save mark**: the request header `X-Multiplayer-Room` with the room's name, which the page in a room
adds to its own save (an Inertia visit), and a slideout never has. The server takes a save of a live
entry, an asset or a user as the room's save only with the mark of that room, from a current member.
The mark gives no access: it only selects `saved` or `outside`. A shared draft has none. Owner:
`resources/js/save-mark.js`, `SaveListener::fromRoom()`.

**Active room**: a room that a user joined in the last 12 hours. The server marks the room's root
element (the entry, asset or user at the top of the owner chain) at each join. Only elements with an
active room get the write lock and the save messages. A nested entry on its
own edit page (`admin/edit/{id}`) has a room of its own, a live entry room. Its join also gives the
room's own element (the nested entry, or its shared draft) the **nested mark**: only a nested element
with this mark gets the save messages. Owner: `src/Rooms/ActiveRooms.php` (`rootOf()`, `hasNested()`,
`TTL`).

**Room registry**: the list of the active rooms and the users in them at this moment, for the Live sessions
utility and other server code. It lists users, as a presence channel does: a user with two pages in a
room is one entry. Its sources: the relay's connections, the broadcaster's HTTP API (the Pusher
protocol's channels and users endpoints), and the recent joins. Results stay in the cache for a few
seconds. Owner: `src/Rooms/RoomRegistry.php`, `src/Rooms/PresenceApi.php`.

**Entry index presence**: the avatars of the users who edit an entry at this moment, in the entry's row of the
entry index. The page asks once for all its rows; the server reads the room registry and sends only the
rooms of entries that the user may view. Owner: `src/Rooms/IndexPresence.php`,
`src/Http/IndexPresenceController.php`; in the browser `resources/js/index-presence.js` (`cp-index.js`).

**Editor limit**, **full room**: the setting `maxEditors`, the most users who edit in one room at the
same time. It counts users, not tabs (a user's second tab always gets in), and not watchers. A room with
that many editors is full: a new editor's page edits alone and says why. Owner: `Rooms::admit()` and
`isFull()` in `src/Rooms/Rooms.php` (it reads the room registry), `RoomRequest::refused()`; in the browser
`loadKeep()` in `resources/js/channels.js` and the bar state `full` in `resources/js/presence-ui.js`.

**Diagnostics**: the server checks of the setup (settings, transport, broadcaster, rate limit, cache, relay,
versions). Each **check result** is pass, warn, fail or skip (the check does not apply), with a message and a fix. The "Test connection"
button of the plugin settings and `php artisan multiplayer:check` run them. Owner:
`src/Diagnostics/Diagnostics.php`, `src/Http/DiagnosticsController.php`, `src/Console/CheckCommand.php`;
in the browser `resources/js/diagnostics.js` (`cp-diagnostics.js`, loaded by the loader at the first click).
The **browser checks** (`resources/js/browser-checks.js`) run after them: the WebSocket, client events and
the relay requests, from the admin's browser.

**Test room**: the room of the browser checks, `multiplayer.diagnostics.<user ID>`. Only the admin whose ID
it has may join it, and the join records nothing. It is not an element's room: `Rooms::parse()` refuses its
name, `Rooms::split()` takes it. Owner: `Rooms::testRoom()`, `Rooms::TEST`.

**Recent joins**: the joins of each room in the last 45 minutes, with the presence data of each user.
The room registry finds the rooms with them, and uses them for the WebSocket users when the broadcaster
cannot tell. Owner: `src/Rooms/RecentJoins.php`.

**Relay load**: the requests to the HTTP relay in the last full minute. Each relay connection counts its
own requests in its record. Owner: `Relay::requestsLastMinute()` in `src/Relay/Relay.php`.

**Removed user**: a user whom a moderator removed from a room. The user is on the room's revoked list
with the end of the removal time (`removalTime`, default 15 minutes): the join rule refuses them in that
room until then, and every member drops their messages. Owner: `src/Rooms/Moderation.php`,
`src/Rooms/RevokedUsers.php`.

**Expel**: to take a user out of a room on the server: the user goes on the room's revoked list, and
the server forgets the user's membership and kept protected fields for that room. A revoke and a
removal both expel. Owner: `RevokedUsers::expel()`.

**Revoked user**: a user whose access to a room the server took away during a session: their
permissions, groups or account status changed. The room gets the server message `revoked`. The user's
page stops live editing, and the other members drop that user's messages. Members who join later get
the list first. The members know the sender of a message from the user ID that the server gives with it:
on a transport without it, they cannot drop the messages of a revoked or removed user. Owner: `src/Rooms/AccessWatcher.php`, `src/Rooms/RevokedUsers.php`,
`src/Rooms/Memberships.php`; in the browser `resources/js/transport.js` (`revoked()`).

**Presence bar**, **notice**: the bar at the bottom right of an edit page shows the members and the
state of the connection (`connecting`, `ready`, `offline`, `error`, `local`, `denied`, `deniedSection`,
`full`). A notice is a short message above the bar: it goes after 8 s, or it is **sticky** and stays
until the user closes it. Owner: `resources/js/presence-ui.js` (`createPresenceUi()`, `showNotice()`).

**Closed room**: a room that the page does not join again: the room of a shared draft that was applied,
or the room where live editing stopped (revoked, removed, ended, full, started again). A stopped room
stays closed until the page shows another room or no room. Owner: `resources/js/closed-rooms.js`,
`stopLive()` in `resources/js/cp.js`.

**User preference**: a choice of one user in the presence bar menu, for example "Show other people's
carets". The browser keeps it in local storage for each user; an admin setting gives the default.
Owner: `resources/js/preferences.js`, the menu in `resources/js/presence-ui.js`.

**Author colors**: the text that each member typed in a plain text field or a CKEditor field in this
session, drawn in the member's presence color. A user preference, off by default. **Authorship** is the knowledge of who
wrote which text; it lasts one session. Owner: `resources/js/authorship.js`, `formPresence()` in
`resources/js/form-presence.js`, `editorAuthors()` in `resources/js/editor-authors.js` (CKEditor fields), the marks, hover and notes
in `resources/js/author-view.js`, the user's choice in `resources/js/presence-ui.js` (`showAuthors()`).

**Anchored comment**: a Craft element comment on selected text in a CKEditor field, with the
`anchoredComments` setting on. Craft keeps the comment; the plugin keeps its **comment anchor**: the
field path in its scope, the quote, and the text before and after it (a text-quote selector, not a
Yjs position). An **orphaned** comment is a comment whose text the anchor cannot find any more: it stays
a normal element comment. Owner: `src/Comments/CommentAnchors.php` (the table, `find()` for the stored
text), `src/Http/CommentsController.php`; in the browser `resources/js/comment-anchors.js` (`findAnchor()`)
and `resources/js/comments.js` (the button, the box, the highlight, the notes in Craft's activity list,
the **comment markers** in the margin and their popover).

**Follow mode**: a page that shows another member's place (field, tab, slideout, caret) while that
member moves. The user's own input ends it. Owner: `resources/js/follow.js`, `followMode()` in
`resources/js/cp.js`.

**Idle tab**: a page whose tab is hidden for the idle time (the `idleTimeout` setting, 30 minutes by
default). It leaves the room, and joins again with a new session when the tab shows again. When the
room is not the one that it left (all members left, the room started again, the server refuses the
tab), or when it cannot join in 15 s, the tab stays out of the room and shows a notice
(`leaveEndedRoom()`). Owner: `resources/js/idle.js` (`watchIdle()`), `startIdleWatch()` in `resources/js/cp.js`.

## Sync

**Transport**: the part of the browser script that syncs a room's Yjs document with the other members.
It sends `hello`, `sync` and `upd` messages and splits large messages into parts. It does not know the
network: a channel carries the messages. Owner: `resources/js/transport.js`. The Transport setting
(`auto`, `echo`, `http`, `off`) selects the channel (`src/Settings.php`).

**Channel**: the network under the transport. `echo` is a Laravel presence channel over WebSocket
(Reverb, Pusher, Soketi, Ably), with client events and an outbox for the rate limit. `http` is the HTTP
relay. Owner: `resources/js/channels.js`, `resources/js/outbox.js`.

**Relay** (HTTP relay): the plugin's own channel for hosts without a WebSocket service. The browsers
poll Craft; each request sends the member's new messages and gets the others' messages since its
cursor. The relay keeps the messages for 2 minutes in the plugin's cache store. Owner:
`src/Relay/Relay.php`, `src/Http/RelayController.php`, `httpChannel()` in `resources/js/channels.js`.

**Relay connection**: one page's connection to a room of the HTTP relay (`conn`), made by `relay/join`.
A user has at most 10 relay connections in one room (`Relay::MAX_CONNECTIONS`, the **relay connection
limit**): a mirror connection counts too, and the next join gets HTTP 429. A connection that does not
poll for the member time (20 s, or more with a long `pollQuiet`) is gone: its next request gets HTTP 410,
and the page joins again. Owner: `Relay::join()`, `Relay::memberTtl()` in `src/Relay/Relay.php`.

**Forward limit**: the most events that the server forwards to the WebSocket for one user in one minute
(3000): the messages of a relay member in a room with WebSocket members, and the last messages of a
WebSocket page that leaves (`rooms/exit`). A request over the limit gets HTTP 429. Owner:
`RoomMessages::mayForward()`, `RoomMessages::FORWARDS_PER_MINUTE`.

**Client event rate**: the most client events that a page sends on the WebSocket in one second (the
setting `clientEventRate`, else a value for the broadcaster). The **outbox** holds the messages that wait
and merges them. Owner: `RoomMessages::clientEventRate()`, `resources/js/outbox.js`.

**Fallback**: with the `auto` transport, a page whose WebSocket does not connect in 8 s uses the HTTP
relay for the rest of the visit. The presence bar says "Slower connection". Owner: `fallbackRelay()`
in `resources/js/channels.js`.

**Mirror**: in a room with members on the WebSocket and members on the relay (after a fallback), each
WebSocket member copies its own messages into the relay with a send-only relay connection: the mirror.
The server forwards the relay members' messages to the WebSocket. The mirror stops when no relay member
is left. Owner: `resources/js/channels.js` (`mirror`), `src/Http/RelayController.php`.

**Seed**: the first member in a room. At the join, only the seed fills empty Yjs fields from its own
form. The other members wait for the room's content, so that no content is there twice. A field that
appears later (a new Matrix block, a field that a condition shows) is filled by the leader of its scope,
not by the seed. A new member is the seed when no member answers its `hello` in 1.5 s, or, when other
users are in the room, when nothing arrives from them in 12 s. The HTTP relay also names the other
pages on the relay at the join (a second tab of the member's own user is not in the member list): the
new member then waits 12 s for them too, or longer with a long `pollQuiet`. On the WebSocket, the server
cannot name a second tab of the member's own user. The new member waits the same 12 s when another page
of its browser says that it can give the room's state (see Tabs), or when a message of a ready client
arrived. Owner: `resources/js/transport.js`
(`HELLO_WAIT`, `SILENT_WAIT`, `slowPages`, `ready` with `{ seed }`), `slowPages()` in `resources/js/channels.js`,
`Relay::others()`, `mayFill()` in `resources/js/awareness.js`.

**Tabs**: the pages of one browser that are in the same room. They share a `BroadcastChannel` for the
room (`multiplayer:{room}`; same origin, no server). A new page asks `who`; a page that can give the
room's state (ready, no watcher, not alone) answers `here`, says `here` when it becomes ready, and says
`bye` when it leaves. The seed rule uses it: a new page does not fill the room while a tab said `here`,
for 12 s at most. Owner: `resources/js/tabs.js` (`openTabs()`), `onHelloTimeout()` in
`resources/js/transport.js`.

**Room ID**: the name of the history of a room's document. The seed makes it, and each member takes it
with the room's state and sends it in `hello`, `sync` and `upd` (`rid`). A room that all members left
and that a new seed filled again has a new room ID. A page that comes back with the document of the
room before must not merge with it: the content would be there twice. A page whose channel joined
again says `back` in its messages for 5 s (`BACK_WAIT`): in that time a member of its own room can say
that the room is still there. When a message has another room ID, one of the two pages leaves the room
(`leaveRoom()`): of two editors the page that came back, else the page of the newer room. The transport
then tells the page script `restarted` (an editor: the page stays out of the room and shows a notice) or
`reseed` (a watcher: the page starts its session again). Both are **local types**, as `leaving`,
`rejected` and `full`: only the page's own transport gives them to its listeners, and a member's message
with such a type is dropped (`LOCAL_TYPES`). Owner: `sameRoom()`, `comeBack()` and `leaveRoom()` in
`resources/js/transport.js`, the `restarted`, `reseed` and `full` listeners in `resources/js/cp.js`.

**Leader**: the member that does the work that one member must do for all: it writes CKEditor's
post-fixes after a remote change, fills the fields that appear after the join (on the page and in a
slideout), and loads the stored values after an outside change. It is the member with the lowest Yjs
client ID among the visible members (in a scope: among the members that have the scope open; for the
work on one field: among the members for whom the field is not protected). A member that is not ready
yet does not lead. A member that just joined is not **settled** until it has the awareness state of each
other ready client, also of each other tab of a user (5 s at most): in that time it does not lead, and the others do not count it. A hidden tab leads only when all members are hidden. A
member's state stays while any message comes from it, and expires after 90 s without one. A member
that is not the leader keeps its own post-fix local (a **hold**) until the leader's version arrives: the
hold ends at once then. When none arrives (the leader left), the member writes its own after a wait
(2 s; 8 s when the page or a member is on the HTTP relay). A member
that opens a slideout tells the room and waits one round trip before it fills the slideout (300 ms
when all members are on the WebSocket, 3 s when the page or a member is on the HTTP relay), so that two members who open it at the same time
agree on the leader. Owner: `isLeader()` and `mayFill()` in
`resources/js/awareness.js`, `settle()` in `resources/js/transport.js`; used in `resources/js/binding.js`, `resources/js/fields.js` and
`resources/js/cp.js`.

**Scope**: one element form on the page, with its own Yjs maps. The page scope (`page`) is the main
form; a slideout scope (`element:{id}`) is the form of a nested entry in a slideout. Two forms have the
same paths (`['title']`), so each scope keeps its values apart. Owner: `slideoutScope()` in
`resources/js/renderers.js`; `resources/js/awareness.js` (`o`, the open scopes).

**Co-edit scope**: the sections, entry types and sites where users co-edit entries (settings
`sections`, `entryTypes`, `sites`, and with `newSections` the excluded lists). An entry out of the co-edit scope gets no room. Not
the same as a form's **scope** above. Owner: `src/Rooms/CoEditScope.php`, `Settings::inScope()`.

## Content

**Section permission**: the co-edit permission of one section (`multiplayer-coEditSection:{uid}`),
nested in the global co-edit permission. The join rule checks it for each entry, with the section of the
entry's top owner entry. Owner: `Multiplayer::sectionPermission()`, `CoEditScope::permits()`.

**Card**, **card list**: a nested entry in a Matrix field in cards view (or an Address), and the list of
these in one field. In a live entry, each member's provisional draft owns its own list, so the server
gives every member's draft the room's list: the same IDs in the same order. Owner:
`src/Rooms/CardLists.php`, `src/Http/CardsController.php`, `src/Rooms/DraftCards.php` (cards that stay
when a member discards their draft); in the browser the `cards` kind in `resources/js/form-cards.js`.

**Rebase**: after a member saves a live entry, each other member's draft gets the entry's saved card
lists (`CardLists::rebase()`). It deletes only the **replaced cards** (the cards that the save gave a
new ID, listed in the `saved` message); the member's own cards that the save did not see are **kept
cards**. The rule: docs/architecture.md, "Saves and the publish flow".

**Leaf**, **generation**: a value field (not text, not Matrix) syncs its value as leaves: one key for
each part (the date and the time of a Date, each cell of a Table). Each table row has a stable ID and a
position. The generation of a value changes when a member clears or replaces the whole value; leaves of
an older generation, and cells of a removed row, do not count. Owner: `resources/js/leaves.js`
(`flatten()`, `unflatten()`), `resources/js/form-values.js`.

**Outside change**: a save of a room's element that does not store the room's state: by a console
command, the API, an import, a user who edits alone, or a member who saves from another place (not
their own provisional draft of the live entry, or a request without the save mark, such as a slideout on
another page). The room gets the server message `outside` with the
changed paths. Every member gets a notice, and the leader loads the stored values into the room, so
that the next autosave does not overwrite them. A page names and loads only the paths that it has a
control for. Owner: `changedOutside()` in `src/Rooms/SaveListener.php`, `src/Http/StoredController.php`,
`outsidePaths()` in `resources/js/outside.js`, `loadStored()` in `resources/js/cp.js`.

**Write lock**: a cache lock for each root entry that runs the element saves of one entry one after
the other. Without it, two members' autosaves can make two provisional drafts at the same moment, and
MySQL can end one with a deadlock. It runs only for entries with an active room. Owner:
`src/Http/Middleware/EntryWriteLock.php`; the `writeLock` setting.

**Protected field**: a field that a condition of the field layout makes read-only (`readonly`) or
hides (`hidden`) for a member's user. The server puts the member's protected fields (their paths) in
the presence data of the join, so every member knows them. The member's page never writes a protected
field into the room, and never seeds it. Owner: `src/Rooms/FieldPolicy.php`; in the browser
`resources/js/policy.js`, `mayWrite()` in `resources/js/fields.js`. `src/Rooms/MemberPolicies.php` keeps the
protected fields of each join: when they change, the server takes the user out of the room.

**UpdateGuard**: the check of a remote Yjs update before the browser applies it: an update that
changes a protected field of its sender is dropped as a whole, with the sender's later updates. Owner:
`resources/js/guard.js`; used in `resources/js/transport.js`.

**Soft lock**: a lock on a value field that a member focuses, with the `softLocks` setting on: the
field is read-only for the other members until the member leaves it, makes no input for the idle time,
or leaves the room. The lock is in the member's awareness state (`lk`); the older lock wins a tie, then the
lowest Yjs client ID. A courtesy, not a security rule. Owner: `resources/js/locks.js` (FieldLocks); used in
`resources/js/form-presence.js`.

**Watcher**: a member with the role `watch`: a user with the permission "Watch live sessions" who
may view the element, but not save it, with the `watchRole` setting on. A watcher sees the live content
and changes nothing: every field is protected for them, their page sends no document update, and the
other members and the HTTP relay drop the document updates of a watcher. A watcher holds no lock and
takes the room's state from an editor: after a new seed (`seeded`), its page starts again. A member who
may save has the role `edit`. Owner: `Rooms::access()` in `src/Rooms/Rooms.php`; in the browser `isWatcher()` in
`resources/js/transport.js`.

**Moderator**: a user with the permission "Moderate live sessions". A moderator ends a session for
everyone in a room (server message `ended`): each member stops live editing and keeps the form's
content. A moderator also removes one member (server message `removed`): see Removed user. Both
actions are in the presence bar menu and in the Live sessions utility. A moderator ends another
member's claim of a field (server message `claim-ended`): every page ignores that claim, and the
holder's page releases it. Owner: `src/Rooms/Moderation.php`, `src/Http/ModerationController.php`.

**Claim**: a lock of the kind `claim` that a member puts on a value field with the claim control
("Keep for me"), with the `claims` setting on. It does not need the focus: it ends when the member
releases it, leaves the room, at its maximum time (`claimMaxTime`), or when a moderator ends it
(`claim-ended`). A claim wins over a soft lock. Owner: `resources/js/locks.js`.

**Server message**: a message that only the server sends to a room: `saved`, `applied`, `discarded`,
`outside`, `revoked`, `ended`, `removed`, `claim-ended`, `comments`. Members cannot fake one. Owner: `src/Rooms/RoomMessages.php`,
`src/Rooms/SaveListener.php`, `src/Comments/CommentAnchors.php` (`comments`); `SERVER_TYPES` in `resources/js/transport.js`.
