# Plugin Store listing

**Name:** Multiplayer
**Short description (max. 150 characters):** Live co-editing for Craft CMS 6. Several authors edit one entry at the same time and see each other's changes and carets.

## Long description

Multiplayer turns Craft's edit page into a shared document. When two or more people open the same entry, they edit it together: every keystroke appears on the other screens at once, and the changes merge without a conflict dialog.

**What you see**

- The other people's carets and selections in every text field, with their names.
- A colored ring with the name on each field that someone else is editing.
- A bar with everyone in the room and the connection state.
- A short note when someone saves the entry, applies the draft, discards their changes, or changes the entry outside the live session.

**What it covers**

- Every Craft 6 field type: CKEditor (tables, block quotes and nested entries included), Title and Plain Text with character merge, Email, JSON, Markdown, Link, Date, Money, Range, Time, Dropdown, Radio Buttons, Checkboxes, Multi-select, Button Group, Country, Icon, Color, Lightswitch, relations (Entries, Users, Assets), Table, Content Block, Matrix inline and cards, Addresses.
- Live entries and shared drafts. In a live entry, each author autosaves into their own draft with the merged content, and "Save" stores everyone's work.
- Assets and user accounts: people who open the same asset or profile edit it together, and "Save" stores everyone's changes.
- Multi-site: each site of an entry has its own room, and Craft's site permissions decide who joins.
- Changes from outside the room: when a console command, the API, an import or a user who edits alone saves the entry, everyone in the room gets a note, and the fields show the stored values.
- Matrix: adds, deletes, duplicates and moves from different people merge. Two people can move blocks at the same time.
- Slideouts of Matrix cards, and undo of your own changes only, in rich text and in plain text fields.
- Field types of other plugins: a field that keeps its value in Craft's form works without code. An API (`CraftMultiplayer.fields`) lets a plugin merge its text character by character, or connect its own editor.

**For teams**

- Follow mode: click a person's avatar, and your page follows them through fields, tabs and slideouts.
- Author colors: each person can show who typed which text in this session, in plain text fields and in CKEditor fields.
- Anchored comments: select text in a CKEditor field and add a normal Craft comment on it. A marker in the margin shows each comment, and its highlight follows the live edits.
- Soft locks and claims for dropdowns, dates and other value fields: the field that one person edits is read-only for the others, and a person can keep a field with "Keep for me". Both are off by default.
- Watch role: a user who may view an entry, but not save it, watches the live session and cannot change anything. Off by default.
- Each person can hide the other people's carets.

**For operations**

- Co-edit scope: choose the sections, entry types and sites where people co-edit.
- Section permission: the co-edit permission has a nested permission for each section, so you choose who co-edits where. An editor limit for each room is optional.
- Moderation: a user with the permission "Moderate live sessions" ends a session for everyone ("End session"), removes a user from a room ("Remove": the user cannot join that room again for 15 minutes by default), or ends a member's claim. Everyone keeps their content. Each action goes into Craft's activity log.
- The Live sessions utility lists the active rooms with their element, site, members, roles, transports and the time when the server last saw them, and the relay load. A moderator ends a session or removes a user there, without opening the entry.
- Entry index presence: the entry index shows, in each row, the avatars of the people who edit that entry at that moment.
- "Test connection": a button in the plugin settings checks the transport, the broadcaster, the cache store and the relay, also from the browser, and gives a fix for each fail. The console command `multiplayer:check` runs the server checks in a deploy script.
- Settings in the control panel or in `config/craft/multiplayer.php`. Works on more than one server and on Octane.

**Hosting**

- Laravel Reverb, Soketi and other self-hosted servers with the Pusher protocol, and Pusher.
- Ably through its Pusher protocol adapter: not tested against a live Ably app.
- No WebSocket server? A built-in HTTP relay works on every host.
- Fallback: when one user's WebSocket is blocked (a proxy, a firewall), that user's page uses the HTTP relay, and the others stay on the WebSocket.
- Data that must stay on your servers: use Reverb, Soketi or the HTTP relay. With Pusher or Ably, the field content and the user names pass through the provider.

**Safety**

- Only users who may save the entry (or the draft, asset or user account) join its room, with the "Co-edit live with others" permission and, for an entry, the permission of its section.
- A user with a hidden or read-only field joins, and the field stays hidden or read-only for them. The other people's browsers drop a change of that field from this user.
- When a user's access changes during a session, their page stops live editing.
- Room members cannot fake the server's messages or other people's names.

## Screenshots

- `docs/screenshots/ckeditor.png`: Three people edit one entry. CKEditor shows a remote caret and a remote selection with names, and the presence bar shows the avatars.
- `docs/screenshots/fields.png`: A ring with a name shows who edits each field. A Plain Text field shows a remote caret and a remote selection.
- `docs/screenshots/presence-menu.png`: The presence bar with its menu open. A click on an avatar follows that person, and the menu has the moderation actions and the display options.
- `docs/screenshots/authors.png`: Author colors show who typed which text in a CKEditor field.
- `docs/screenshots/comments.png`: An anchored comment on text in a CKEditor field, with its marker in the margin and its highlight.
- `docs/screenshots/entry-index.png`: The entry index shows the avatars of the people who edit an entry.
- `docs/screenshots/live-sessions.png`: The Live sessions utility lists the active rooms with their members, and has "End session" and "Remove".
- `docs/screenshots/settings.png`: "Test connection" on the settings page shows the result of each check.

## Requirements

Craft CMS 6.0.0-beta.4 or later and PHP 8.5. For WebSocket: a broadcast connection with Reverb, Pusher, Soketi or Ably; without one, the HTTP relay needs only a cache store with locks (Redis, Memcached, the database, or the `file` store on one server).

## Optional

CKEditor (`craftcms/ckeditor` 6.0.0-beta.4 or later) for rich text. The plugin is tested with CKEditor 5 v48, the version that `craftcms/ckeditor` 6 ships. Without it, all other field types are co-edited.
