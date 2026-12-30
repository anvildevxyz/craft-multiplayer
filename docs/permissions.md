# Permissions

## The co-edit permission

"Co-edit live with others" (Users → permissions → Multiplayer; the key is `multiplayer-coEdit`). It covers every kind of room: shared drafts, live entries, assets and user accounts. Admins always have it. A user without it edits alone, and the bar says why. The user also needs Craft's own permission to save the entry, draft, asset or user account (see [Join rule](#join-rule)).

### The permission of each section

The co-edit permission has a nested permission for each section, as Craft's own section permissions: "Co-edit entries in “News”" (the key is `multiplayer-coEditSection:{section UID}`). A user co-edits the entries of a section (shared drafts and live entries) only with the global permission and the permission of that section. A nested entry on its own edit page belongs to the section of its top owner entry. An entry with no section (its top owner is not an entry), assets and user accounts need only the global permission.

- **Without the section permission:** the user edits alone. The bar says "You edit alone: you do not have the co-edit permission for this section." The server tells the edit page in its props (`multiplayer.denied: 'section'`), so the page sends no join request. The join rule refuses the user too.
- **New sections:** a section that is made later has no permission for anybody but admins. Give it to the users and groups that must co-edit there.
- **During a session:** when an admin takes the permission of a section away, the server takes the user out of the rooms of that section (see [Access that changes during a session](#access-that-changes-during-a-session)).

## The watch role

"Watch live sessions" (the key is `multiplayer-watch`) lets a user who may view an element, but not save it, join its live session as a **watcher**. The setting `watchRole` ("Watch role") must be on: it is **off by default**. With it off, a user who may only view gets no room.

- **Who:** a user with the watch permission and Craft's permission to view the element (an entry, a shared draft or an asset). A user who may save the element and co-edit joins with the role `edit`, also with the watch permission. A user who may save the element but may not co-edit it (no co-edit permission, or none for the section) is never a watcher: that user edits alone, as without the watch role. Nobody watches a user account (it has private data), a revision or a provisional draft. A watcher needs no co-edit permission and no section permission: the actions that join a room and read it (`auth`, `rooms/keep`, `rooms/exit`, `relay/*`) let a watcher through. The actions that write (`rooms/stored`, `cards/*`, `comments`), the anchors of the comments (`comments/anchors`) and the entry index presence (`rooms/index`) are for co-editors only.
- **The page:** Craft shows a read-only edit page to a user who may not save the element. Such a page starts a session only when the server tells it that the user may watch (the edit page's props have `multiplayer.watch`). The join rule then gives the role.
- **The role:** the join rule returns `edit` or `watch`, and the server puts it in the member data (`role`), with the watcher's protected fields: every field (`**` and `element:*|**`, read-only).
- **What a watcher sees:** the live content, the others' carets and the presence bar. The bar marks watchers ("Ann (watching)", a dashed avatar), and a watcher's own bar says "You watch: you cannot change anything."
- **What a watcher cannot do:** the watcher's form is read-only. The watcher's page never fills a field, never answers a hello and sends no document update (`upd`, `sync`): only awareness, `hello`, `pull` and `beat`. While an editor is in the room, a watcher waits for the editor's state and does not seed. The other members do not wait for a watcher's answer when they join, and a watcher does not break a tie between members who join at the same time. A watcher holds no soft lock and no claim: the other pages drop its locks.
- **A new seed:** an editor who joins a room with only watchers fills the room from its form, and sends `seeded`. A watcher's state is from before, so its page starts the session again with an empty document and takes the editor's state. Without this, the old content and the new seed would add up. Craft does not autosave for a user who may not save.
- **Enforcement:** the other members' UpdateGuard drops every document update of a watcher and shows the notice "The changes of {name} no longer reach you". In an answer (`sync`) of an editor, the guard does not judge the changes of a watcher's clients: they are from the time when the user was an editor. The HTTP relay (and the page exit request) refuses document messages of a watcher with 403. On the WebSocket, the broadcaster relays them, and the guard drops them.
- **During a session:** when a watcher loses the watch permission or the view permission, or gets the permission to save, the role changes, and the server takes the user out of the room (see [Access that changes during a session](#access-that-changes-during-a-session)). The page can join again with the new role.

## Join rule

Code: `src/Rooms/Rooms.php`.

The broadcaster relays client events from every member, and the server never sees them. So the join check is the main access control: a member must be someone who may save the element. The fields that a member may not change are the member's protected fields (see [Protected fields](#protected-fields)). A user may join when all of these are true:

- The settings allow rooms of this kind, and the transport is not `off`. An entry must be in the co-edit scope (see [Co-edit scope](configuration.md#co-edit-scope)).
- The user may access the control panel and has the "Co-edit live with others" permission (admins always have it). Else, with the watch role on, the user may join as a watcher (see [The watch role](#the-watch-role)). For an entry, the user also has the co-edit permission of its section (see [The permission of each section](#the-permission-of-each-section)).
- The user is active. Craft signs out users who are suspended, deactivated or pending, and the join check refuses them too. A locked user (too many failed logins) stays signed in and may join, as in Craft. A user whom an admin impersonates can have any status.
- **Shared draft:** the user may save the draft (Craft's policy also checks the site, and for another user's draft the "save peer drafts" permission). A provisional draft is never a draft room: it is one user's private autosave.
- **Live entry:** the ID is a canonical entry (no draft, no revision), and the user may save it, because any member's "Save" stores the merged content.
- **Field conditions** do not block the join: a field that a user condition **hides** from the user, also on a hidden tab or a native field such as Title, Alt or Email, and a field that an edit condition makes **read-only** for the user. These are the member's protected fields: see [Protected fields](#protected-fields).

A user who may only view is refused and edits alone (the bar says so).

**Editor limit:** with the setting `maxEditors`, the join rule also refuses a new editor when the room has that many editors: the editor edits alone, and the bar says "This live session is full: you edit alone." The limit counts users, not tabs, and not watchers. A watcher always gets in. See [Editor limit](configuration.md#editor-limit).

**Multi-site:** Craft's policy checks the `editSite` permission when a user joins (see [Multi-site](configuration.md#multi-site)).

**The actions** (`routes/actions.php`) are on the control panel's action trigger and on the site's, with the same user check on both:

| Actions | Check | Answer |
|---|---|---|
| `auth`, `rooms/keep`, `rooms/exit`, `relay/*` | The `CoEditor` middleware with `watch`: the co-edit permission, or a user who may watch | 401 without a signed-in user, 403 without the permission |
| `rooms/index`, `rooms/stored`, `comments`, `comments/anchors`, `cards/*` | The `CoEditor` middleware: the co-edit permission | 401 without a signed-in user, 403 without the permission |
| `rooms/end`, `rooms/remove`, `rooms/end-claim` | The `Moderator` middleware: the permission "Moderate live sessions" (see [Moderation](#moderation)) | 401 without a signed-in user, 403 without the permission |
| `diagnostics` | The action checks the user itself: admins only | 401 without a signed-in user, 403 for a user who is no admin |
| `config` | No middleware. The answer tells a user without the co-edit permission that co-editing is off for them | 403 without a signed-in user who may access the control panel |

A user who may access the control panel is necessary for each action. The rate limits of the actions are in [HTTP relay](transports.md#http-relay).

## Protected fields

Code: `src/Rooms/FieldPolicy.php`; in the browser `resources/js/policy.js`.

A user for whom a user condition of the field layout hides a field or a tab, or an edit condition makes a field read-only, joins the room like everyone else.

The server finds these fields for the user and the room (the field policy), from the conditions that you already set in the field layout, also in nested layouts (Matrix entry types, Content Blocks, Addresses) at every depth. A field on a hidden tab is hidden. When a field is hidden and read-only, it is hidden. Conditions on the entry's own values are the same for every member and protect nothing.

The join answer adds the fields to the member's presence data, on the WebSocket (the presence channel auth) and on the HTTP relay (the relay join): `protected`, a list of field paths with the kind `hidden` or `readonly`. The server sets this data, as the user ID and the name, so a member cannot fake it. Admins and users that every condition matches get an empty list.

What the member sees and does:

- A read-only field is read-only in the member's form, as Craft shows it on page load. The form shows the room's value of the field, live. The other fields stay open.
- A hidden field stays hidden: Craft does not draw it, and the live session does not show its content to the member. A Matrix entry that another member adds reaches the member's form without its hidden fields. The content is still in the room's document in the member's browser: hidden is not secret (see [Limitations](limitations.md)).
- The member's page never writes the field into the room. When the member is the first in the room (the seed), it does not fill the field from its form. The leader among the members who may change the field fills it 5 s after it joins. When every member has the field protected, the field stays empty in the room, and no autosave changes it.
- Craft ignores a hidden or read-only field when it saves the member's autosave, so the autosave keeps the content that the other members wrote.
- A protected rich text (CKEditor) field is not bound to the room: it keeps the value of the page load, read-only.
- The work that one member does for all (fill an empty field, write CKEditor's post-fixes, load the stored values after an outside change) goes to the leader among the members who may change the field.
- The card actions refuse a change of a card list that is read-only for the user.
- When the user's protected fields change during the session (a group, a permission, a condition), the server takes the user out of the room, as for revoked access: the page stops live editing, and after a reload it joins with the new fields. The server compares the fields at each access change, at the heartbeat of a WebSocket page (`rooms/keep`) and at the relay's recheck (`MemberPolicies`).

A path is the form path of the field: `fields.summary`, `title`.

- In an inline Matrix field, `fields.blocks.entries.*.fields.body` (`*` is any entry); in a slideout (Matrix in cards view, Addresses, entries in CKEditor), `element:*|fields.body`; an entry type that nests itself gives `**` (any depth).
- A path covers the fields below it.
- The paths do not name the entry type: when a field is read-only in one entry type of a Matrix field, the field of the same handle is read-only for that member in the other entry types of the field too, and a field in a slideout is read-only in every slideout (the same for hidden fields).
- The page makes such a field read-only for the member when Craft shows it editable.

### UpdateGuard

Code: `resources/js/guard.js`, called by `resources/js/transport.js`.

The server does not read the room's messages, so a changed browser script could still write a protected field into the room, and another member's autosave would store it. Each member's browser checks a remote Yjs update before it applies it, on the WebSocket and on the HTTP relay:

- It decodes the update without applying it, and finds the fields that the update changes: the value leaves (`form-values`), the texts (`form-text`), the card lists (`form-structure`), the Matrix entries (`form-blocks`), the shared types of other plugins' field types (`own…`), the CKEditor fields, and the slideout scopes (`…@element:12`). A delete counts as a change. A field type from another plugin that uses `window.CraftMultiplayer.fields` gets the same check, with no extra code.
- When one of these fields is protected for the sender (from the sender's presence data, which the server sets), it drops the whole update: Yjs cannot apply part of one. It also drops every later update of that client, because they build on the dropped one, and the repairs (the gap check, `pull`) do not ask that client again.
- It shows a notice one time for each sender: "The changes of {name} no longer reach you." The browser console names the sender (name, user ID, Yjs client ID) and the fields.
- An answer to a join or a repair (`sync`) also holds the changes of other members. There, the guard judges each insert by the user of the Yjs client that made it, when it knows that client from its messages in this session. When an answer holds a protected change of another member, the page drops only that answer, and the console names the author: the member who passed it on is not blamed. A page takes an answer only while it joins, after its own hello, or after its pull to that member.
- The parts of an update that the page has already (a whole state sent again) do not count.
- The user of a Yjs client is the first user that the server names for it. A message of another user with that client ID is dropped.
- The first values of a new Matrix entry (its snapshot in the Matrix field's model) count as a change of the Matrix field. The form does not take the fields of that snapshot that are protected for the member who wrote it.

An honest page never writes a protected field, so only a changed or faulty client is affected. The guard decodes Yjs updates (Yjs 13.6, `package.json`): check it after a Yjs update.

## User accounts

Who may join a user account's room (besides the co-edit permission):

- the account owner;
- a user with the permission "Administrate users" (`administrateUsers`);
- for an admin's account: only admins.

Craft lets anyone with "Edit users" save another account. But the member who clicks "Save" stores everyone's changes with their own rights. So a member with only "Edit users" must not share the form: they could type a new email into an admin's form, and the admin's own save would store it. They still edit other accounts alone.

## Access that changes during a session

Code: `src/Rooms/AccessWatcher.php`, `src/Rooms/Memberships.php`, `src/Rooms/RevokedUsers.php`.

The server remembers the rooms that each user joined (cache, 12 h, the newest 50 rooms of a user).

- **The check:** when a user's permissions, groups or account status change (suspended, deactivated, deleted), or a group's permissions change or the group is deleted, it runs the join check again for each of those rooms. The check runs after the change is stored, also when the request, command or job then fails.
- **The revoke:** if the join check refuses the user, the server sends `revoked` to the room: the user's page stops live editing and shows the notice "Your access to this room changed, so live editing stopped. Reload the page to go on.", and the others ignore that user's messages from then on. On the HTTP relay, a 403 for a joined member has the same effect.
- **A locked user:** a lock does not revoke: a locked user stays in their rooms.
- **A suspended user:** a revoke holds while the user is suspended or deactivated: each later join check (`rooms/keep`, the relay) refuses them, and `rooms/exit` refuses a user on the room's revoked list.

`tests/e2e/revoke.mjs` (`npm run e2e:revoke`) tests it.

A change of the plugin settings or of the co-edit scope does the same for every member (`AccessWatcher::settingsSaved()`, `entryMoved()`):

- After a save of the plugin settings (a kind of room off, the transport `off`, a smaller co-edit scope), the server runs the join check for each member of each room with a recent join (`RecentJoins`, 45 minutes) and sends `revoked` for the members that it refuses.
- After a save of an entry with another entry type, or a move to another section (`EntryMovedToSection`), it checks the members of that entry's rooms (of the shared draft: its rooms).
- A `revoked` message goes to the WebSocket also when the Transport setting has no WebSocket any more: the pages that joined before the change are still there.
- A settings change in `config/craft/multiplayer.php` or by a deploy of the project config sends nothing: the members get it at their next join check, the heartbeat of a WebSocket page (at most 30 minutes) or the relay's check (at most 5 minutes).

The server also keeps the room's revoked users (`src/Rooms/RevokedUsers.php`):

- A revoke lasts 12 hours, and a removal by a moderator lasts until the end of its removal time (at most 24 hours).
- A page loads this list before it joins (`rooms/keep`), so a member who joins later also drops them.
- The HTTP relay refuses a revoked user's requests at once and leaves them out of its member lists.
- A user leaves the list when they join the room again with access: the channel auth of a new WebSocket subscription, or the relay join.
- The heartbeat (`rooms/keep`) never takes a user off the list, and a refused heartbeat records nothing: a page that stays subscribed with its old presence data stays revoked.
- For a revoked user who has access again, `rooms/keep` answers 403 with the list; the page joins, and the join takes the user off the list.

Limit: Reverb and Pusher cannot remove a page from a presence channel, so a revoked page with a changed script stays on the channel until it reloads; every member ignores what it sends. Pusher's "terminate user connections" needs Pusher's user authentication, which the plugin does not use.

## Moderation

The permission "Moderate live sessions" (`multiplayer-moderate`) lets a user end a live session for everyone in the room, or remove one member from it, from the presence bar or from the [Live sessions utility](configuration.md#live-sessions-utility) (without opening the element). In the room, a moderator also ends another member's claim of a field. Admins always have it. It does not need the co-edit permission.

- **End a session:** the presence bar menu (the "⋯" button) of a moderator has "End session for everyone". After a confirmation, the browser sends `rooms/end` with the room. The server checks the permission (403 without it) and that the moderator may view the room's element (404 when not, or when it does not exist). Then it sends the server message `ended` to the room through the same path as `saved` and `revoked`, so members cannot fake it. When the server cannot send the message, the answer is 503 and the page says "The session did not end. Try again." That is: the broadcast fails and no member on the HTTP relay takes the message, or, without a WebSocket, the relay's cache store refuses it. Without a WebSocket, an empty room is no failure.
- **The members:** each member, also the moderator (a moderator who edits alone gets "You ended the live session for everyone."), stops live editing and sees "{name} ended the live session. You edit alone. Reload the page to join again." The form keeps its content, and Craft's own autosave still runs. A reload joins the room again.
- **Remove a member:** the presence bar menu of a moderator has "Remove {name}" for each other member. After a confirmation, the browser sends `rooms/remove` with the room and the user ID. The server checks the same things as for `rooms/end`, and that the user is a member of the room (422 for no user, a user who is not in the room, or the moderator themselves). Only an admin removes an admin (403). Then it sends the server message `removed` with the user and the moderator, and puts the user on the room's revoked list (the same list as for [access that changes during a session](#access-that-changes-during-a-session)) with the end of the removal time. When the server cannot send the message (the same rule as for `rooms/end`), the answer is 503 and nothing changes.
- **The removed member** sees "{name} removed you from the live session. You edit alone. You can join again later." The form keeps its content, and Craft's own autosave still runs. A page that misses the message (the HTTP relay refuses its next poll first, or the heartbeat `rooms/keep`) gets the same message in the 403 answer, and shows the same notice. Every other member, also a member who joins later (`rooms/keep` gives the list), drops the removed user's messages. The HTTP relay refuses the user's requests at once.
- **Removal time:** the join rule refuses the removed user in that room for `removalTime` minutes (default **15**, see [Settings](configuration.md)). Other rooms stay open for the user. After that time, the user can join again: the join takes them off the list. A revoke during the removal time does not end it early. A removal is not a ban: a moderator who wants to stop a user for longer takes away their co-edit permission.
- **End a claim:** with [claims](configuration.md#claims) on, a moderator in the room sees an enabled claim control on a field that another member keeps: "Kept by {name} since {time} · End claim" (its accessible name is "End the claim of {name} on {field}"). For other members, this control stays disabled. One click sends `rooms/end-claim` with the room, the holder's user ID, the field key, its scope (`page`, or `element:{id}` for a slideout) and the claim's start (`since`, in the holder's clock). The server checks the same things as for `rooms/remove`: the holder must be a member of the room, and only an admin ends an admin's claim (403). It answers 422 for a bad field key, scope or start. Then it sends the server message `claim-ended` with the holder, the field key, the scope, the start and the moderator. When the server cannot send the message (the same rule), the answer is 503 and the page says "The claim did not end. Try again." When the action succeeds but no message arrives, the control is enabled again after 5 s.
- **The claim's end:** every page ignores that holder's claims of the field that started at or before the start in the message, also while the holder's awareness still has them. The start comes from the holder's clock, so all pages drop the same claims, also a page that gets the message late. The holder's page releases the claim and tells the user "{name} ended your claim on {field}." A claim that the holder starts after the end counts again. A member cannot end another member's claim: the action needs the moderate permission (403), and every page drops a member's message with a server type (`claim-ended` too). The server does not know the claims (they are in the members' awareness), so it does not check that the claim exists, and it does not keep the end. A page that misses the message (its WebSocket reconnects at that moment) still shows the claim; the moderator can end it again.
- **Log:** each moderator action goes into Craft's activity log (source "Multiplayer", event "Ended a live session", "Removed a member from a live session" or "Ended a claim"), with the moderator as the actor, the room's element as the subject, and the room name (for a removal the user's ID and name, for a claim the holder's user ID, the field key and the scope) in the data. When the activity log fails, the plugin reports the error, and the action goes into Laravel's log with the event's class name, the moderator's user ID and the data: `[multiplayer] SessionEnded by user 5: {"room":"…"}` (also `MemberRemoved` and `ClaimEnded`).
