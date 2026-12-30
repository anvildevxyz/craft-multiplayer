# Configuration

## Settings

**Settings → Plugins → Multiplayer** (stored in the project config) has the settings that the table marks with "settings page". `config/craft/multiplayer.php` can set all settings; only this file sets the advanced settings ("file").

| Setting | Default | Values | Where | What it does |
|---|---|---|---|---|
| `transport` | `auto` | `auto`, `echo`, `http`, `off` | settings page, file | How the browsers reach each other: see [Choose a transport](transports.md#choose-a-transport) |
| `drafts` | `true` | boolean | settings page, file | Users who open the same shared draft edit it together |
| `liveEntries` | `true` | boolean | settings page, file | Users who open the same entry edit it together. Each user autosaves into their own provisional draft with the merged content |
| `assets` | `true` | boolean | settings page, file | Users who open the same asset edit it together (see [Assets and user accounts](#assets-and-user-accounts)) |
| `users` | `true` | boolean | settings page, file | Users who open the same user account edit it together |
| `showCarets` | `true` | boolean | settings page, file | The default of the user preference "Show other people's carets" (see [Carets](#carets)) |
| `sections` | `'*'` | `'*'` (all), `''` (none), or a list of section UIDs | settings page, file | The sections whose entries users co-edit (see [Co-edit scope](#co-edit-scope)) |
| `entryTypes` | `'*'` | `'*'` (all), `''` (none), or a list of entry type UIDs | settings page, file | The entry types that users co-edit |
| `sites` | `'*'` | `'*'` (all), `''` (none), or a list of site UIDs | settings page, file | The sites in which users co-edit entries |
| `newSections` | `false` | boolean | settings page, file | With a list of sections or entry types: a section or entry type that is made later co-edits too |
| `excludedSections`, `excludedEntryTypes` | `[]` | lists of UIDs | settings page (each save sets them), file | With `newSections`: the sections and entry types that do not co-edit |
| `authorColors` | `true` | boolean | settings page, file | Users can turn on author colors in text and CKEditor fields (see [Author colors](#author-colors)). `false`: the menu has no checkbox, and no page shows the colors |
| `softLocks` | `false` | boolean | settings page, file | Soft locks on value fields: a value field that a member focuses is read-only for the other members (see [Soft locks](#soft-locks)) |
| `softLockIdle` | `60` | 0 to 3600 (seconds) | settings page, file | A soft lock ends after this time without input in the field. `0`: only when the member leaves the field or the room |
| `claims` | `false` | boolean | settings page, file | Claims of value fields: a member can keep a value field ("Keep for me") until they release it (see [Claims](#claims)) |
| `claimMaxTime` | `1800` | 60 to 86 400 (seconds) | settings page, file | The maximum time of a claim |
| `watchRole` | `false` | boolean | settings page, file | Users with the permission "Watch live sessions" who may view an element, but not save it, join its room as watchers (see [The watch role](permissions.md#the-watch-role)) |
| `maxEditors` | `null` | `null` (no limit), or 1 to 1000 | settings page, file | The most users who edit in one room at the same time. A user counts once, also with two tabs. Watchers do not count (see [Editor limit](#editor-limit)) |
| `anchoredComments` | `false` | boolean | settings page, file | Users can select text in a CKEditor field and add a Craft comment on it (see [Anchored comments](#anchored-comments)). `false`: only Craft's own element comments |
| `idleTimeout` | `30` | 0 to 1440 (minutes) | settings page, file | A hidden tab leaves the room after this time, and joins again when it shows (see [Idle tabs](#idle-tabs)). `0`: never |
| `removalTime` | `15` | 1 to 1440 (minutes) | settings page, file | A user whom a moderator removes from a live session cannot join that room again for this time (see [Moderation](permissions.md#moderation)) |
| `writeLock` | `true` | boolean, or an environment variable such as `$MULTIPLAYER_WRITE_LOCK` | settings page, file | Runs the saves of one entry one after the other (see [Write lock](architecture.md#write-lock)). Keep it on unless your cache store is not shared |
| `pollActive` | `300` | 100 to 60 000 (ms), not more than `pollQuiet` | file | HTTP relay: the time between two polls while the room is active. All tabs of a user share 1200 relay requests a minute: with 300 ms, about 6 active rooms; with 100 ms, 2 |
| `pollQuiet` | `1500` | 100 to 60 000 (ms) | file | HTTP relay: the time between two polls while the room is quiet (no message in the last 5 s). A hidden tab waits two times this value |
| `clientEventRate` | `null` | `null`, or 1 to 1000 | file | The most client events that a browser sends in one second. `null`: 8 with the `pusher` driver (Pusher, Soketi), 12 with Ably, Reverb with rate limiting its limit minus 2 (at least 1), else no limit |
| `cacheStore` | `null` | `null`, or the name of a store in `config/cache.php` | file | The cache store of the HTTP relay, the write lock and the room lists. `null`: the app's default store |
| `clientHost` | `null` | `null`, or a host name | file | The WebSocket host for the browser, when it is not the host that PHP uses. `null`: the `host` of the broadcast connection (see [Soketi](transports.md#soketi-and-other-servers-with-the-pusher-protocol) and [Reverb in production](transports.md#reverb-in-production)) |
| `clientPort` | `null` | `null`, or 1 to 65 535 | file | The WebSocket port for the browser. `null`: the `port` of the broadcast connection, else 443 with `https` and 80 with `http` |
| `clientScheme` | `null` | `null`, `http`, `https` | file | The WebSocket scheme for the browser. `null`: the `scheme` of the broadcast connection, else `https` |

## The config file

`config/craft/multiplayer.php` overrides any setting, for example per environment. Craft does not store a setting that this file overrides. The plugin checks the values of this file with the rules of the settings page: a value that is not valid (an unknown transport or cache store, a poll interval under 100 ms, a `pollActive` more than `pollQuiet`, a negative `idleTimeout` or `softLockIdle`, a `claimMaxTime` under 60, a `maxEditors` under 1, a scope that is not `'*'` or a list of UIDs) goes back to its default value, and a warning goes to the log: one time in an hour for each setting and value. The `settings` check of the "Test connection" button and of `php artisan multiplayer:check` names these settings (see [Troubleshooting](troubleshooting.md)).

```php
<?php
// config/craft/multiplayer.php: only the variables that are set override the stored settings.
return array_filter([
    'transport' => env('MULTIPLAYER_TRANSPORT'),
    'writeLock' => env('MULTIPLAYER_WRITE_LOCK'),
    'cacheStore' => env('MULTIPLAYER_CACHE_STORE'),
    'idleTimeout' => env('MULTIPLAYER_IDLE_TIMEOUT'),
    'showCarets' => env('MULTIPLAYER_SHOW_CARETS'),
    'softLocks' => env('MULTIPLAYER_SOFT_LOCKS'),
    'softLockIdle' => env('MULTIPLAYER_SOFT_LOCK_IDLE'),
    'claims' => env('MULTIPLAYER_CLAIMS'),
    'claimMaxTime' => env('MULTIPLAYER_CLAIM_MAX_TIME'),
    'watchRole' => env('MULTIPLAYER_WATCH_ROLE'),
    'maxEditors' => env('MULTIPLAYER_MAX_EDITORS'),
], fn ($value) => $value !== null && $value !== '');
```

The plugin reads no environment variable itself, so it works with `php artisan config:cache`. With `config:cache`, run it again after each change to `config/craft/multiplayer.php` or to the environment variables that this file reads. The plugin has no config file to publish: make this file yourself. `vendor:publish --tag=multiplayer --force` publishes only the browser scripts, so it does not change this file.

The names of the environment variables in the example are your choice: only this file reads them. A setting that is not in the file keeps the value of the settings page, else its default.

## Permissions

The plugin has three permissions and one nested permission for each section: `multiplayer-coEdit`, `multiplayer-coEditSection:{section UID}`, `multiplayer-watch` and `multiplayer-moderate`. Their rules and the join rule are in [Permissions](permissions.md).

## Editor limit

The setting `maxEditors` ("Maximum editors in a room") limits the users who edit in one room at the same time. **Default: no limit** (`null`, an empty field on the settings page).

- **Who counts:** users, not tabs. A user with two tabs (or two browsers) in a room counts once, as in a presence channel. A second tab of a user who is in the room already always gets in. Watchers (the role `watch`, see [The watch role](permissions.md#the-watch-role)) do not count, and a watcher always gets in.
- **A full room:** an editor who opens the page of a room that has `maxEditors` other editors edits alone. The presence bar says "This live session is full: you edit alone." The editor does not become a watcher, also when the watch role is on. Craft's own autosave still runs, as for any user who edits alone. A reload tries again: the editor joins when a member left.
- **Members in the room** keep their place: their heartbeat (`rooms/keep`) and the relay's check do not count them against themselves. A lower limit does not take members out of a room. A member who leaves the room loses their place: a tab that was hidden longer than `idleTimeout`, or a page that lost its connection to the relay. If the room is full when that tab or page joins again, the page stops live editing and shows that the session is full. A reload tries again.
- **How the server counts:** the join check reads the users of the room from the room registry (see [Live sessions utility](#live-sessions-utility)), only when a limit is set. The page asks before it joins (`rooms/keep`); the answer is 403 with `full: true`, and the page does not join. The relay join answers the same. Before the server refuses, it reads the room's users again (not the list in the cache), so a second tab of a member who joined a moment ago gets in. A refused user is not a member of the room any more: when that user saves the element alone, the room gets the outside-change notice (see [Changes from outside the room](architecture.md#changes-from-outside-the-room)).
- **A soft limit:** the room registry keeps its list for 5 seconds. Two editors who open the page in the same seconds can both get in, so a room can have a few more editors than the limit for a short time. When the broadcaster cannot tell the WebSocket users (no answer, or Ably), the count uses the recent joins: a user who left early still counts until their join is 45 minutes old.

## Carets

Each user can hide other people's carets. The presence bar has a menu (the "⋯" button, "Co-editing options") with the checkbox "Show other people's carets".

- With the checkbox off, no remote carets, name tags or selections show, in CKEditor fields and in text fields. The presence bar and the field rings (with their names) still show, so the user still knows who is here and which field each member edits.
- The choice is a user preference: the browser keeps it in its local storage, for each user, so it stays after a reload. The setting `showCarets` (default `true`: carets shown) is the default for users who made no choice.
- In a CKEditor field, the name tag is above its caret. In the first line of the field it stays. Below the first line it covers words of the line above, so it shows for 3 s after the caret moved and then fades; the caret keeps the member's color.
- The menu closes with Escape, a click outside, or when the focus goes to an element outside the bar. Escape closes the open menu wherever the focus is (Safari does not put the focus on a button that the mouse clicks), and it does not close a slideout under the menu.

## Author colors

Each user can show who wrote which text in this session. The presence bar menu has the checkbox "Show author colors".

- With the checkbox on, the text that each member typed in a plain text field (Title, Plain Text, and the other fields with a text input or a text area) or in a CKEditor field (also in lists and tables) has the member's presence color: a line under the text and a light background.
- A hover over colored text shows the author's name.
- For a screen reader, the field has a description, for example "Ann Lee wrote “New title”." The description names the first 20 parts of text, and then how many more parts have an author.
- While the checkbox is on, the menu shows a legend below it: the name of each user that the page saw in this session, with the user's color (the page's own user first, with "(you)"; a member who left stays in the list). The legend is the description of the checkbox, so a screen reader reads the names when the focus comes to the checkbox.
- The checkbox is off by default. The choice is a user preference in the browser's local storage, so it stays after a reload.
- The setting `authorColors` (default `true`) lets the admin turn the feature off for everyone: then the menu has no checkbox.

Authorship lasts one session: it starts with the room and ends when all members leave.

- Text from before the session has no color: the stored content that a page puts into the room (at the start, in a slideout, after a change from outside the room) has no author.
- The colors are only drawn over the field: they are never in the field value or in the CKEditor model, so the saved content does not change.
- In a CKEditor field, text that moves to another block (Enter, Backspace, a moved block) keeps its author's color.
- An undo or a redo (also in a text input) gives deleted text back with its author's color.
- In a CKEditor field, the CKEditor post-fixes, `setData` and the new IDs of nested entries have no author.
- The page counts an entry of the room's author list only when the server's presence data has the same user for the member's tab, so a member cannot write an entry under another user's name. The page does not check the entry's copies (text that moved): a changed script can mark its own text as a copy of another member's text, so the colors are not proof (see [Limitations](limitations.md)).
- After a reload, the user's own earlier text keeps its color: the tab keeps its earlier client IDs in its session storage.

## Anchored comments

With `anchoredComments` on ("Anchored comments", default off), a user can comment on selected text in a CKEditor field:

- A selection in a CKEditor field that the user co-edits shows the button "Comment" next to it. It opens a box for the comment. With the keyboard, Ctrl+Alt+M (on a Mac also Cmd+Option+M) opens the box. Type `@` to mention someone, as in Craft's own comment box.
- Limits: the selected text has at most 1000 characters (a longer selection shows no button), and the comment has at most 10 000 characters, as Craft's own comments. An element has at most 200 anchored comments in each site: the server refuses the next one (HTTP 422) and says "This element has 200 comments on text. It cannot have more. Delete a comment first." A deleted comment makes room; a normal Craft comment is always possible.
- The plugin creates a normal Craft comment on the element, with Craft's comment service: the comment, the mentions and the mention notifications are Craft's own. The comment shows in the element's activity list, also without the plugin. The list shows a new comment after it loads again.
- The plugin keeps a link from the comment to the text, the comment anchor, in its own table: the field, the quoted text, and up to 32 characters before and after it. It is not in the field value: the saved HTML never has anchor markup.
- A click on the comment in the activity list highlights its text and scrolls to it, also in a later session. The list shows the quote under the comment ("On “…”"): the quote is a button, so the keyboard shows the text too.
- While the highlight shows, it follows the live edits of all members: text that a member types or deletes before the commented text does not move it off the words, and an edit in the commented text changes the highlight with the text. Text typed right before or after the commented text stays out of it. After the session, the quote finds the text again.
- A marker in the margin, right of the CKEditor field, shows each anchored comment next to the first line of its text. Its name is "Comment by {name}" (the comment's author). A click on the marker highlights the text and opens the comment: its author and its text, as Craft shows them. Escape or "Close" closes it. When a member adds, edits or deletes a comment, the markers of the other members in the same room change too, without a reload. A comment whose text is gone has no marker. The markers are not in the field value: the saved HTML never has marker markup.
- When the text changed, the anchor finds it again: first the exact quote (where the quote is more than once, the place with the same text before and after it), then the text between the text before and after it, when that text is like the quote (a small change). When the text is gone, the comment is orphaned: it stays as a normal element comment, and the list says "The commented text was removed." When the text comes back (an undo), the page finds it again in 3 seconds, or at once when the user clicks the comment.
- The anchor belongs to the canonical element, as Craft's comment does: a comment on a draft keeps its anchor when the draft is applied. When Craft deletes the comment, the plugin deletes its anchor.
- In a slideout, the comment belongs to the slideout's nested entry.
- A user for whom a condition of the field layout hides the field (or a field that contains it, also the Matrix field of a card in a slideout) gets no anchor of a comment on it: no quote, no highlight and no marker. For them it is a normal element comment.

The setting only shows or hides the button and the links. Turned off, the comments stay normal Craft comments.

## Soft locks

With `softLocks` on ("Soft locks on value fields", default off), a value field that a member focuses is locked for the other members. Value fields are the fields that do not merge character by character: dropdowns, radio buttons, checkboxes, lightswitches, dates, colors, numbers, asset and entry pickers, and the fields of other plugins that keep their value in Craft's form. Text fields (Title, Plain Text, CKEditor), Matrix fields and the fields of other plugins with their own editor never lock.

- The other members see "{name} is editing" in the field's name tag and a dashed ring. The field is read-only for them. A live region tells a screen reader "{name} is editing {field}. The field is read-only for you." and later "{field} is free again."
- The lock ends when the member leaves the field, after `softLockIdle` seconds without input in it (default 60; `0`: no idle end), or when the member leaves the room (closes the page, or loses the connection: then after the expiry of their state, up to 90 s).
- A page does not take a lock that another member holds. When two members focus the same field at the same time, the older lock holds (then the member with the lowest Yjs client ID), on every screen. The other member's field becomes read-only.
- A member's page does not take a lock on a field that is protected for the member.
- While the focus is in the field's menu, popover or modal (a date picker, an asset or entry select modal), the lock stays. The idle time ends it there.
- With `softLocks` off, nothing locks: the last change of a value field wins.

A soft lock is a courtesy, not a security rule: each page makes the field read-only for its own user. The server and the UpdateGuard do not check locks, so a changed script can still change a locked field.

## Claims

With `claims` on ("Claims of value fields", default off), a member can keep a value field for some time, also without the focus in it. Each value field that the member may change has a claim control in its header ("Keep for me"; its accessible name is "Keep {field} for me"). The control shows when the pointer is over the field or the keyboard focus is in it.

- After a click, the field is read-only for the other members. Their claim control shows "Kept by {name} since {time}" and is disabled, and their live region tells "{name} keeps {field} since {time}. The field is read-only for you."
- The holder's control is "Release" ("Release {field}"): one click ends the claim on all screens.
- The claim ends when the member releases it, leaves the room (closes the page, or loses the connection: then after the expiry of their state, up to 90 s), or after `claimMaxTime` seconds (default 1800: 30 minutes). Other pages also ignore a claim one minute after its end time. A page also ignores a claim with times that the plugin's own page cannot write: a length of more than `claimMaxTime`, a start in the future, or a time that is not a whole number. Each page reads the times of a claim in its own clock, so a wrong clock on the holder's computer does not end a claim early.
- A claim wins over a soft lock. A member cannot keep a field that another member keeps or edits at that moment (a soft lock): the control is disabled.
- When two members keep the same field at the same time, the older claim holds (then the lowest Yjs client ID). The other member's claim ends.
- A field without its own field box (`craft-field`) has no claim control, for example a field in a Content Block.
- A claim also ends when the member closes the slideout of the field, when the field becomes protected for the member, or when the field leaves the member's form for more than 2 s (a condition of the field layout hides it).
- With `claims` off, no field has a claim control, and no claim counts.
- A moderator can end another member's claim with the claim control: see [Moderation](permissions.md#moderation).

A claim is a courtesy, as a soft lock: the server and the UpdateGuard do not check it.

## Follow mode

A click on another member's avatar in the presence bar follows that member: the page shows the member's field and scrolls to their caret (or to the field, when the caret is not in view or hidden).

- While the member moves to another field, another tab or the slideout of a card, the page follows: it opens the tab, opens the slideout (as a double click on the card does) and scrolls.
- An indicator at the top of the page says "You follow {name}" and has a "Stop following" button.
- Follow mode stops when the user presses a key (Escape too), clicks, or scrolls with the wheel or a touch; with the stop button; with a second click on the avatar; and when the member leaves the room or loses access to it (with a notice).
- Escape ends only follow mode: a slideout that follow mode opened stays open.
- Follow mode does not move the focus: the slideout that it opens does not show the user in its first field.
- When the member has more than one tab, the page follows a tab that is in a field first, then a visible tab, then the tab that changed last.
- Follow mode does not close a slideout when the member leaves it, and it does not follow a member to another page.
- The avatars of the others are buttons "Follow {name}" with a pressed state; the own avatar is not.

## Co-edit scope

The settings `sections`, `entryTypes` and `sites` choose where users co-edit entries (shared drafts and live entries). Each is `'*'` (all, the default), `''` (none: no checkbox) or a list of UIDs; UIDs stay the same in the project config across environments. An entry co-edits when its section, its entry type and the site of the room are all in the scope. With the default values, every entry co-edits. The settings page stores "all" in the project config as the list `['*']`; the file accepts `'*'` and the list.

- **Out of the scope:** the join rule refuses the entry's room, and the edit page does not start a session: no presence bar, as when the setting of the room kind is off. The server tells the edit page in its props (`multiplayer.inScope`).
- **New sections and entry types:** with a list, a section or entry type that is made later is **out of the scope** by default. Turn on `newSections` ("Co-edit in new sections") to put new ones in the scope. Then the plugin does not read the selected list, but the excluded list: each save of the settings page stores the sections and entry types that exist then and are not selected (`excludedSections`, `excludedEntryTypes`). All others co-edit, also the ones that are made later. The settings page shows the new ones selected. In `config/craft/multiplayer.php`, with `newSections`, set the excluded lists: a list of selected sections there, with no excluded list, puts all sections in the scope. A save of the settings page does not change the excluded list of a setting that this file sets.
- **Nested entries:** an entry in a Matrix field on its own edit page belongs to the section of its top owner entry. Its own entry type counts. A nested entry whose top owner is not an entry has no section: only its entry type and site count.
- **Assets and user accounts** have no scope: the settings `assets` and `users` turn them on or off.

In `config/craft/multiplayer.php`:

```php
return [
    'sections' => ['0a1b2c3d-…'],   // the UID of the News section
    'entryTypes' => '*',
];
```

## Idle tabs

A forgotten tab must not keep polling the relay or stay the leader. When a tab is hidden for `idleTimeout` minutes (default 30; the user changed to another tab, or minimized the window), it leaves the room: it says goodbye, stops polling, and another member becomes the leader. The other members see it leave the presence bar. A hidden tab gets no local input: the user must show it first. A visible tab never leaves because of the idle time. `0` turns the timeout off. Browsers run the timers of hidden tabs less often, so a tab can leave up to about one minute late.

When the tab shows again, it joins again with the normal `hello` and `sync`: it shows the content that the others wrote in the meantime, without a reload. The user's undo history starts again. The form is inert until the tab knows the room again (usually under 2 s), so that no keystroke is lost. When the tab cannot join in 15 s (the WebSocket server is down, the relay does not answer), the form works again without live editing, with the notice below.

When the room ended while the tab was away, the tab does not join again: all members left, the room started again without this tab's content, or the server refuses the tab (a shared draft was applied, the user's access changed). Others may have saved newer content, or the tab has changes that the room does not have, so neither side may overwrite the other. The form stays as it is and works without live editing, and a notice asks the user to reload the page. A user who is alone in a room and comes back after the idle time also gets this notice.

## Long rich text

**Craft 6.0.0-beta.4 cuts HTML fields at 20 000 bytes on save.** Its HTML sanitizer uses Symfony's default `maxInputLength`. Turn the limit off in `AppServiceProvider::boot()`:

```php
HtmlSanitizers::defaults(fn (HtmlSanitizerConfig $config) => $config->withMaxInputLength(-1));
```

## Assets and user accounts

Users who open the same asset, or the same user account (the profile screen), edit it together. These element types have no drafts and no autosave: the members edit the same form, and the member who clicks "Save" stores everyone's changes. The others get a notice. Users are not localized, so one room covers all sites (`multiplayer.user.{id}.1`). The settings "Co-edit assets" and "Co-edit user accounts" turn this off.

Who may join a user account's room: see [User accounts](permissions.md#user-accounts).

## Multi-site

Each site of an entry has its own room (`multiplayer.entry.{id}.{siteId}`): the people on one site edit that site's content together. Craft's policy checks the `editSite` permission when a user joins. Fields that are not translatable (Craft's default for custom fields) are shared by all sites. Two people on two sites of the same entry do not merge their edits of such a field: the last save wins, as in Craft without the plugin. When a save on one site changes the other sites, the people there get a notice and can reload.

## Live sessions utility

**Utilities → Live sessions** lists the active rooms: the element (with a link to it), the kind of room, the site, the users in the room, and "Last seen".

- Each user has a name (the full name, as in the presence bar), a role (`edit`, or `watch` for a watcher), the transports (`websocket`, `relay`, or both) and the time when the server last saw them.
- For a user on the HTTP relay, that is the last relay request. For a user on the WebSocket, it is the last join or heartbeat (a page sends a heartbeat every 30 minutes): the WebSocket messages do not pass the server, so the server does not know when the user typed last.
- "Last seen" of a room is the newest time of its users.
- A user with two pages in a room shows once, as in a presence channel.
- The top of the page shows the number of rooms, the transport setting and the relay load: the requests to the HTTP relay in the last full minute.

**Who sees it:** moderators: admins, and users with the permission "Moderate live sessions" (see [Moderation](permissions.md#moderation)). A moderator who is no admin sees only the rooms of elements that they may view. Craft lists a "Live sessions" permission under Utilities, but it has no effect: the plugin decides who sees the utility. Other users get 403 from its URL (`admin/utilities/multiplayer-live-sessions`).

**Moderator actions:** each room has "End session", and each member (not the moderator themselves) has "Remove". A moderator who is no admin has no "Remove" for an admin.

- Each action asks for a confirmation, and then does the same as the action in the presence bar: the same server message (`ended` or `removed`), the same checks, the same removal time and the same activity log entry.
- A moderator does not have to open the element. After the action, the utility shows again with a message ("The live session ended. Its members edit alone." or "The member was removed from the live session."; the result is in the URL, `?multiplayer=ended|removed|failed`, because the moderator actions keep no session).
- The list shows the new state: after "End session", the room's members are not in the list until they join again (a member with activity in the same second as the end stays until their page leaves); a removed member is not in the list.
- When the action does not work (the server cannot send the message, see [Moderation](permissions.md#moderation); the member left the room; the element is gone), the utility shows "The action did not work. The list shows the current state. Try again." and nothing changes.
- The relay load and the estimate note count only the rooms that the moderator sees.

**Where the data comes from** (`src/Rooms/RoomRegistry.php`):

- **HTTP relay:** the connections of each room in the plugin's cache store. A page that polls is in the room. Each connection counts its requests of this minute and of the last minute in its own record, so the relay load needs no extra cache write.
- **WebSocket (Reverb, Pusher, Soketi):** the broadcaster's HTTP API, the channels and users endpoints of the Pusher protocol, signed with the app secret of the broadcast connection. PHP must reach the broadcaster's API at the connection's `host`, `port` and `scheme` (for Pusher's cloud: `api-<cluster>.pusher.com`).
- **Recent joins** (`src/Rooms/RecentJoins.php`): each join is kept for 45 minutes, with its time. The heartbeat of a WebSocket page (every 30 minutes) records a join again. The utility uses the recent joins to find the rooms, and for the names of WebSocket users. When the broadcaster does not answer in 2 seconds, or has no such API (Ably), the WebSocket users come from the recent joins. Then they are an estimate: a user who left the room early still shows until their join is 45 minutes old. The page tells you when this is so.

Users whose access the server revoked are not in the list. The results stay in the cache for 5 seconds. A join writes the recent joins at most every 10 minutes for each user and room, under a short lock on the room's key.

## Entry index presence

The entry index shows the avatars of the users who edit an entry at that moment.

- **Names:** as everywhere in the plugin (the presence bar, the field name tags, the author colors, the notices, the Live sessions utility), a user shows with their full name, or with the username when the account has no full name. Only the name tag of a caret shows the first name, because a full name covers too much text there; the initials are the first letters of the first two words of that name.
- **Avatars:** each avatar is in the entry's row (in the table view: next to the title) and has the user's presence color and initials. A screen reader reads "{name} edits this entry". A row shows three avatars; a "+2" mark names the others.
- **A click** on an avatar opens the edit page of the room: the entry for a live entry room, the draft for a shared draft room. The user then joins the session at once.
- **Which rooms:** the live entry room of each entry on the page, and the rooms of its shared drafts. An index that shows drafts also shows a shared draft's users in the draft's own row. Rooms of every site count; the link opens the room's site. Your own pages are not in the list, and watchers (the role `watch`) are not either: they do not edit.
- **Who sees it:** users with the co-edit permission ("Co-edit live with others"). The avatars show only rooms of entries that the user may view (Craft's `view` policy of the room's entry or draft). Users without the permission see no avatars, also watchers with only "Watch live sessions". When the transport is `off`, or a kind of room is off (`drafts`, `liveEntries`), there are no avatars for it.
- **Requests:** the loader (`cp.js`) loads a small script (`cp-index.js`, about 5 KB) on entry index pages only. The page sends one request with the IDs of all its rows (`POST actions/multiplayer/rooms/index`): when the page opens, when its rows change (a search, a sort, the next page), and every 30 seconds while the tab shows. The server reads the rooms from the room registry (see [Live sessions utility](#live-sessions-utility)), whose list stays in the cache for 5 seconds for all users. So a new member shows after at most about 35 seconds. The rate limit is 60 requests a minute for each user (`multiplayer-index`); a page that gets 429 asks again in the next round. A request has at most 500 entries: a longer page (a structure, or cards that load more) shows the avatars of its first 500 rows. When the cache of the room registry ends, one request makes the new list and the requests at the same moment wait for it, so that many index pages do not all ask the broadcaster.
- **Estimates:** when the broadcaster cannot tell the WebSocket users (no answer, or Ably), the avatars come from the recent joins, as in the utility: a user who left early still shows until their join is 45 minutes old.

## Fixed limits and times

These values are constants in the code: no setting changes them. The table gives each limit that an operator or a user can meet, and what the server or the page does at the limit. The status codes are in [HTTP status codes](troubleshooting.md#http-status-codes).

### Limits

| Limit | Value | At the limit | Code |
|---|---|---|---|
| Relay connections of one user in one room | 10 (one for each tab; a mirror connection counts too) | `relay/join` answers 429. The presence bar says "Offline. Your changes sync when the connection is back.", and the page tries again after 1, 2, 4 and 8 s, then every 10 s, until a tab of the user leaves | `Relay::MAX_CONNECTIONS` |
| Messages in one relay request | 500 | 422. The plugin's page sends at most 400 in one request | `RelayController::MAX_MESSAGES` |
| Size of one relay request | 512 000 bytes (the body, and the messages as JSON) | 413. The plugin's page sends at most 400 000 bytes in one request | `RelayController::MAX_BYTES` |
| Stored messages of one relay room | 64 MB of members' messages in the last 2 minutes | `relay/sync` with messages answers 429 until batches expire. A relay page sends its messages again later. A poll without messages and the server messages still work | `Relay::MAX_ROOM_BYTES` |
| Size of one poll answer | About 1 MB of messages | The rest comes with the next poll | `Relay::MAX_RESPONSE_BYTES` |
| Messages that a relay member can miss | 400 batches, or 2 minutes | The member gets a reset and syncs the full state again | `Relay::MAX_BACKLOG`, `Relay::BATCH_TTL` |
| Events that the server forwards to the WebSocket for one user | 3000 a minute | `relay/sync` and `rooms/exit` answer 429. A relay page sends its messages again later | `RoomMessages::FORWARDS_PER_MINUTE` |
| Last messages of a WebSocket page that leaves (`rooms/exit`) | 100 messages, 64 000 bytes | 422 for more messages, 413 for more bytes. The plugin's page sends at most 60 000 characters | `ExitController` |
| Size of one server event on the WebSocket | 9000 bytes | A forwarded batch goes in more than one event. A `saved` message leaves out a card list that is too large, and sends the new IDs of CKEditor nested entries in more than one message (see [Saves and the publish flow](architecture.md#saves-and-the-publish-flow)) | `RoomMessages::EVENT_BYTES` |
| Size of one message part | 6000 characters on the WebSocket and after a fallback, 200 000 on the HTTP relay | The page sends a larger message in parts, at most 2000 parts | `channels.js`, `MAX_PARTS` in `transport.js` |
| Requests a minute for each user | 60 to 1200, for each group of actions | 429 (see [HTTP relay](transports.md#http-relay) for the table) | `Multiplayer::boot()` |
| Editors in one room | The setting `maxEditors` (default: no limit) | 403 with `full: true`. The page edits alone (see [Editor limit](#editor-limit)) | `Rooms::admit()` |
| Entries in one request of the entry index presence | 500 | 422. The plugin's page sends its first 500 rows | `IndexPresence::MAX_IDS` |
| Paths in one request for stored values (`rooms/stored`) | 200 | 422 | `StoredController::MAX_PATHS` |
| Cards in one card list request (`cards/adopt`) | 1000 | 422 | `CardLists::MAX_CARDS` |
| Field key of a claim that a moderator ends | 1000 characters | 422 | `ModerationController::KEY_MAX` |
| Quote of an anchored comment | 1000 characters, with 32 characters before and after it | No "Comment" button for a longer selection | `CommentAnchors::MAX_QUOTE`, `CommentAnchors::CONTEXT` |
| Anchored comments of one element in one site | 200 | 422 with a message for the next comment on selected text. `comments/anchors` gives the newest 200 | `CommentAnchors::MAX_ANCHORS` |
| Steps of the search for one changed quote (cells of the edit distance tables) | 4 million | The search stops: the comment is orphaned when no place before that was like the quote. The first place is always compared | `CommentAnchors::MAX_WORK` |
| Steps of all quote searches of one `comments/anchors` request | 8 million | The anchors after that get `found: null` (not known): the page does not show them as orphaned | `CommentAnchors::REQUEST_WORK` |
| Rooms that the server remembers for one user | 50 (the newest) | An older room of that user gets no `revoked` message when the user's access changes | `Memberships::MAX_ROOMS` |

### Times

| What | Time | Code |
|---|---|---|
| A new member waits for an answer to its `hello` before it is the seed | 1.5 s; up to 12 s when other users are in the room, or when the HTTP relay names other pages that still poll (a second tab of the user); with a `pollQuiet` of more than 2.6 s: 3 × `pollQuiet` + 4 s | `HELLO_WAIT`, `SILENT_WAIT` in `transport.js`, `slowPages()` in `channels.js` |
| A new member waits for the presence states of the other members before it can lead | Until the state of each ready client (each tab) arrived, 5 s at most | `SETTLE_WAIT` in `transport.js` |
| A member that is not the leader waits for the leader's repair of a CKEditor field (a table cell) | Until the repair arrives; at most 2 s, or 8 s when the page or a member of the room is on the HTTP relay. One round trip more (300 ms or 3 s) for each client with a lower Yjs client ID, for 5 clients at most | `FIX_FALLBACK` in `binding.js`, `FIX_WAIT_RELAY`, `turnOf()` in `editor-options.js` |
| A member that opens a slideout waits before it fills the slideout's empty fields | 300 ms; 3 s when the page or a member of the room is on the HTTP relay | `SCOPE_WAIT`, `scopeWait()` in `editor-options.js` |
| A member's text in a new plain text field waits for the leader's shared text | 2 s at most | `CREATE_WAIT` in `form-text.js` |
| A page that came back to its room waits before it leaves for another room ID | 5 s | `BACK_WAIT` in `transport.js` |
| The page collects local document updates | 40 ms | `BATCH_MS` in `transport.js` |
| The page sends its presence state (caret, selection, focus) | After 60 ms without a change, and every 300 ms while it changes | `SEND_EVERY`, `SEND_LATEST` in `awareness.js` |
| Presence heartbeat, and the expiry of a member's state | 15 s, 90 s | `HEARTBEAT`, `EXPIRE` in `awareness.js` |
| The WebSocket must connect before a page with `auto` uses the HTTP relay | 8 s | `FALLBACK_AFTER` in `channels.js` |
| A WebSocket page stops its mirror after the last message of a relay member | 60 s | `RELAY_IDLE` in `channels.js` |
| The page's WebSocket closes after its last room | 10 s | `ECHO_IDLE` in `channels.js` |
| Heartbeat of a WebSocket page (`rooms/keep`: the join rule runs again) | 30 minutes | `KEEP_EVERY` in `transport.js` |
| The HTTP relay runs the join rule again for a member | 5 minutes | `Relay::RECHECK_AFTER` |
| A relay connection that does not poll leaves the room | 20 s, or 2 × `pollQuiet` + 10 s when that is more | `Relay::memberTtl()` |
| The HTTP relay keeps a batch of messages | 2 minutes | `Relay::BATCH_TTL` |
| A ready page whose channel fails (no refusal) asks again | After 5 s, then 10, 20 and 40 s, at most 60 s | `REJOIN_AFTER`, `REJOIN_MAX` in `transport.js` |
| The page loads the plugin config again after a failed request | After 5 s, then 10, 20 and 40 s, at most 60 s | `CONFIG_RETRY` in `channels.js` |
| An idle tab that shows again must join | 15 s, longer while parts of the room's state arrive | `REJOIN_LIMIT` in `cp.js` |
| A notice that is not sticky shows | 8 s | `NOTICE_TIME` in `presence-ui.js` |
| Other pages ignore a claim after its end time | 60 s | `CLAIM_GRACE` in `locks.js` |
| The server remembers an active room, a member's rooms and a member's protected fields | 12 hours after the last join | `ActiveRooms::TTL` |
| A revoke stays on the room's revoked list | 12 hours; a removal until its end | `RevokedUsers` |
| A recent join. Also: a save by a user counts as a member's save for this long after the user's last join or heartbeat | 45 minutes | `RecentJoins::RECENT`, `Memberships::isCurrent()` |
| The room registry keeps its list | 5 s | `RoomRegistry::CACHE_TTL` |
| The room registry waits for the broadcaster's API | 2 s for each request | `PresenceApi::TIMEOUT` |
| The entry index asks for its presence again | Every 30 s | `REFRESH` in `index-presence.js` |
| A write action waits for the write lock, and holds it | 10 s (then it runs without the lock), 30 s | `EntryWriteLock` |
| A card action waits for Craft's lock of a new provisional draft | 5 s, then 409 | `CardLists::ensureDraft()` |

