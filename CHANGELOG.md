# Release Notes for Multiplayer

<!--
When you tag a release, change "Unreleased" in its heading to the date (YYYY-MM-DD): Craft reads
"## X.Y.Z - YYYY-MM-DD" for its Updates screen. Then add "## <next version> - Unreleased" above it.
What goes into an entry: see CONTRIBUTING.md, "Changes".
-->

## 1.0.0-beta.4 - 2026-12-30

### Changed

- The plugin is tested with Craft 6.0.0-beta.7. The connection check shows no version warning for it.

## 1.0.0-beta.3 - 2026-12-30

### Changed

- The plugin icon has the design of the other anvildev plugins.

## 1.0.0-beta.2 - 2026-12-30

### Changed

- The package metadata has the developer name of the Plugin Store account and a support e-mail address.

## 1.0.0-beta.1 - 2026-12-30

### Added

**Rooms**
- Live co-editing in four kinds of rooms: a shared draft, a live entry, an asset and a user account. "Save" stores the work of all members.
- Presence: a bar with the members and the connection state, remote carets and selections with names, and a colored ring on each field that someone else edits.
- Saves, "Apply draft" and "Discard changes": the other members see who did it, and their card lists follow the saved entry.
- Changes from outside the room (a console command, the API, an import, a user who edits alone) go into the room, so the next autosave does not overwrite them.
- Multi-site: each site of an entry has its own room.
- Co-edit scope: the settings `sections`, `entryTypes` and `sites` choose where users co-edit entries (default: all). With `newSections` on, a section or entry type that is made later co-edits too.
- Editor limit (`maxEditors`, default: no limit): the most users who edit in one room. A user counts once with all their tabs, watchers do not count, and an editor who finds the room full edits alone.
- Idle tabs (`idleTimeout`, default 30 minutes, 0: off): a hidden tab leaves the room after this time. When it shows again, it joins again and gets the newest content without a reload.

**Fields**
- Every Craft 6 field type, with Matrix (inline and cards), Table, Content Block, Addresses and the slideouts of cards. Concurrent Matrix moves, adds and deletes merge.
- Values with parts (Date, Link, Money, Table) merge part by part: two members who change different parts both keep their change. Two table rows added at the same time both stay.
- CKEditor fields merge character by character, with tables, block quotes and nested entries. `craftcms/ckeditor` is optional.
- Undo and redo revert only your own changes, in CKEditor fields and in plain text inputs.
- An API for the field types of other plugins (`window.CraftMultiplayer.fields`).

**Review**
- Caret display: each user can hide other people's carets, name tags and selections with "Show other people's carets" in the presence bar menu. The setting `showCarets` sets the default (shown).
- Author colors: with "Show author colors" on in the presence bar menu (off by default), the text that each member typed in this session has the member's color, in plain text fields and in CKEditor fields. The setting `authorColors` turns the feature off for everyone.
- Anchored comments (`anchoredComments`, default off): a user selects text in a CKEditor field and adds a normal Craft comment on it. A marker in the margin shows each comment, and the highlight of its text follows the live edits of all members.
- Follow mode: a click on a member's avatar follows that member through fields, tabs and slideouts. A key, a click or a scroll stops it.

**Transports**
- Reverb, Pusher, Soketi and other servers with the Pusher protocol, and Ably through its Pusher protocol adapter.
- An HTTP relay for hosts without WebSockets. With the `auto` transport, a page whose WebSocket does not connect uses the relay.
- The setting `transport` chooses the transport: `auto` (default), `echo`, `http` or `off`. The settings `pollActive` (default 300 ms) and `pollQuiet` (default 1500 ms) set the poll times of the relay, `clientEventRate` the client events a second on the WebSocket, and `clientHost`, `clientPort` and `clientScheme` the WebSocket address for the browser.
- Limits for the plugin's actions: rate limits for each user (HTTP 429), size limits for each relay request (HTTP 413 and 422), and at most 10 relay connections of one user in one room.

**Permissions and safety**
- The permission "Co-edit live with others", with a nested permission for each section. Only users who may save the element join its room.
- Protected fields: a user for whom a condition of the field layout hides a field or makes it read-only joins the room, and the field stays hidden or read-only for that member. The other members' browsers drop a change of such a field from that member.
- Watch role (`watchRole`, default off; permission "Watch live sessions"): a user who may view an entry, a draft or an asset, but not save it, joins its live session as a watcher. A watcher sees the live content and the carets, and cannot change anything.
- Soft locks on value fields (`softLocks`, default off; `softLockIdle`, default 60 s): a value field that a member focuses is read-only for the other members, until the member leaves it or makes no input for the idle time. Text fields never lock.
- Claims of value fields (`claims`, default off; `claimMaxTime`, default 30 minutes): a member keeps a value field with "Keep for me". The field is read-only for the others until the member releases it, leaves the room, or the maximum time ends.
- Moderation: the permission "Moderate live sessions" lets a user end a session for everyone, remove one member (who cannot join that room again for `removalTime` minutes, default 15) and end another member's claim. Each action goes into Craft's activity log.
- When a member's access changes during a session, live editing stops for them.
- Room members cannot fake the server's messages or other members' names.
- A write lock for each entry (`writeLock`, default on), so that two members' drafts made at the same moment do not fail.

**Operations**
- Settings page, and `config/craft/multiplayer.php` for all settings. Works on more than one server and on Octane, with a shared cache store (`cacheStore`, default: the app's default store).
- German translations.
- A "Live sessions" utility for moderators: the active rooms with their element, users, roles, transports and last activity, and the relay load. It has "End session" for each room and "Remove" for each member.
- Entry index presence: the entry index shows, in each entry's row, the avatars of the users who edit that entry at that moment. A click on an avatar opens the entry or the shared draft of the room.
- Diagnostics: a "Test connection" button in the plugin settings checks the transport, the broadcaster keys, the rate limit, the cache store, the relay and the versions, and tests the connection from the browser; each result has a fix. The console command `multiplayer:check` runs the server checks and ends with exit code 1 when a check fails.

See the docs in `docs/`, and the known limits in `docs/limitations.md`.
