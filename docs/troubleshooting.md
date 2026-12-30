# Troubleshooting

## Test the setup

Two tools check the setup. Both run the same server checks (`src/Diagnostics/Diagnostics.php`) on the saved settings.

- **Test connection:** the button at the top of **Settings → Plugins → Multiplayer** (admins only). It runs the server checks, then the [browser checks](#browser-checks), and shows each check with pass, warning, fail or skipped, a message and a fix. The button's script (`cp-diagnostics.js`) loads at the first click. Save your changes before you click it.
- **Console command:** `php artisan multiplayer:check` prints the same results. The command has one optional argument, the name of a check, and no options: `php artisan multiplayer:check cache` runs one check. The names are `settings`, `transport`, `broadcaster`, `rateLimit`, `cache`, `relay` and `versions`. The exit code is 1 when a check fails (a warning does not count), and 2 for an unknown check. So a deploy script can stop:

  ```bash
  php artisan multiplayer:check || exit 1
  ```

| Check | What it tests | Fail or warning, and the fix |
|---|---|---|
| `settings` | The values of the plugin settings after the overrides of `config/craft/multiplayer.php`. | Warning: a setting has a value that is not valid, so the plugin uses its default value. The message names each such setting and the rule that its value failed. The log has the same warning, one time in an hour for each setting and value (see [Other symptoms](#other-symptoms)). Correct the value in `config/craft/multiplayer.php` or its env variable, or save the plugin settings again. |
| `transport` | The Transport setting against the broadcast connection (`BROADCAST_CONNECTION`). | Fail: `echo` with a broadcast connection that has no Pusher protocol (`log`, `null`) or no key: nobody can co-edit. Set `BROADCAST_CONNECTION` to a Reverb, Pusher, Soketi or Ably connection with its keys, or set Transport to Automatic or HTTP relay. Warning: Transport is `off`. A value that the plugin does not know (for example from an env variable in `config/craft/multiplayer.php`) does not get to this check: the plugin uses `auto`, and a warning in the log names the setting. With `auto` and no such connection, the check passes: the pages use the HTTP relay. |
| `broadcaster` | The keys of the broadcast connection: `key`, `secret` and `app_id` (Reverb, Pusher, Soketi), or an Ably key of the form `public:secret`. The message names the address that the browsers connect to (with `clientHost`, `clientPort` and `clientScheme`). Only with a WebSocket: with `auto` and a connection without a key (or without the Pusher protocol), the result is "skipped", because the pages and the server use only the HTTP relay (the `transport` check says so). | Fail: a key is missing (with `echo`, also the `key` itself). Set `REVERB_APP_KEY`, `REVERB_APP_SECRET` and `REVERB_APP_ID` (or the `PUSHER_…` keys, or `ABLY_KEY`) in `.env`. Fail: the browsers have no host (a Reverb or Soketi connection without `host`). Set `REVERB_HOST` (or the `host` option), or the setting `clientHost`. |
| `rateLimit` | The limit of client events: Pusher 10 a second, Ably, Reverb with or without rate limiting, or the setting `clientEventRate`. Only with a WebSocket. | Warning: Reverb's rate limit allows fewer than 10 messages a second for each connection (pings count too), so fast typing gets to the others later. Increase `rate_limiting.max_attempts` in `config/reverb.php`, or turn rate limiting off. |
| `cache` | The plugin's cache store (`cacheStore`, else the app's default): a write and a read, locks, and a store that all servers share. | Fail: the store did not keep a value, has no locks, or is the `array` store (it keeps nothing after the request). Warning: the `file` store: other servers do not share it, which is correct only with one server. Use Redis, the database or Memcached. |
| `relay` | A test message through the HTTP relay from one test connection to another, with its time. Only with the `auto` or `http` transport. The check uses the relay store directly, in the room `multiplayer.diagnostics.server`, which no page can join; only its message counter stays after the check. | Fail: the message did not get through (see the `cache` check). Fail: "The check stopped with an error: The test room has too many connections. Try again in a minute.": other checks run at the same time. Warning: more than 500 ms. Use a faster cache store (Redis), or the WebSocket. |
| `versions` | The installed Craft and CKEditor versions against the versions that the plugin is tested with (`Diagnostics::TESTED`), and the plugin version. | Warning: a version that is not tested. It can work. Update the plugin, or run the e2e suites (see [tests/README.md](../tests/README.md)) before you use it in production. |

A check that throws an error fails with "The check stopped with an error: …": read the error, and the log in `storage/logs`. A check that does not apply to the settings is skipped, and its message says why ("Not used: …"). A skip is not a fail. The server checks cannot see what only a browser sees: for example client events that are off in the Pusher dashboard, or a WebSocket port that the browser cannot reach. The browser checks find these errors.

### Browser checks

After the server checks, the "Test connection" button tests the connection from the admin's browser (`resources/js/browser-checks.js`). The console command does not run them. The browser opens two connections to the admin's **test room** (`multiplayer.diagnostics.<user ID>`) and sends a message from one connection to the other. Only the admin whose ID the room has may join it, and the join records nothing (no membership, no recent join). The browser checks use the config of the page (`actions/multiplayer/config`), so they use the same host, port and keys as an edit page. Each connection, join and message may take 8 seconds.

| Check | What it tests | Fail, and the fix |
|---|---|---|
| `websocket` | Two WebSocket connections connect and join the test room. Only with a WebSocket (`echo`, or `auto` with a WebSocket). | Fail: the browser cannot connect. The message names the host and the port (for example `wss://ws.example.com:6001`). Check that the WebSocket server runs, and that the browser can reach this host and port (a firewall, a proxy, a TLS certificate). The browsers use `clientHost`, `clientPort` and `clientScheme`, else the host, port and scheme of the broadcast connection. Fail: the browser connected, but cannot join the test room (the channel auth answer is in the message). Check that the WebSocket server has the same app key and secret as Craft. Fail: the WebSocket client stopped with an error (for example without a key): see the `broadcaster` check. |
| `clientEvents` | A client event from one test connection gets to the other. Only when the `websocket` check passed. | Fail: client events are off, so nobody can co-edit. Pusher: in the Pusher dashboard, open the app, then **App Settings**, and turn on **Enable client events**. Soketi: set `SOKETI_DEFAULT_APP_ENABLE_CLIENT_MESSAGES=true` (or `enable_client_messages` of the app) and restart Soketi. Reverb: set `accept_client_events_from` of the app in `config/reverb.php` to `members` (the default) or `all`, and restart Reverb. |
| `httpRelay` | A test message through the relay requests (`relay/join`, `relay/sync`, `relay/leave`) from one test connection to the other, with its time. Only with the `http` transport, or `auto` (the fallback). | Fail: a request failed (the message has its HTTP status) or the message did not get through. Check the server checks (`cache`, `relay`) and `storage/logs`. A proxy or a firewall must let POST requests to the action URL through. |

When co-editing is off for the page (for example Transport `off`), the browser checks are skipped.

## What you see

First look at the presence bar at the bottom right, and at the browser console. `CraftMultiplayer.status()` in the console gives the room, the transport, the members and the CKEditor version. `localStorage['multiplayer:debug'] = '1'` (then reload) logs the join, the answers and the repairs.

In each state below, the form keeps its content, and Craft's own save and autosave work. "The user edits alone" means: the page is not in the room, as without the plugin.

### The presence bar

| The bar says | Cause | What to do |
|---|---|---|
| No presence bar | The page is not an edit page with a room: revisions, read-only pages (except for a watcher, see [The watch role](permissions.md#the-watch-role)) and other element types get none. Or the setting for this kind of room (`drafts`, `liveEntries`, `assets`, `users`) is off, or the entry is not in the [co-edit scope](configuration.md#co-edit-scope). Or the published script is old or missing. Or the request for the plugin config (`actions/multiplayer/config`) failed: the page asks again after 5 s, then with longer waits up to 60 s, and the bar shows when the config loads. | Check the settings. Read the status of the `config` request in the browser's network panel. Run `php artisan vendor:publish --tag=multiplayer --force` (see [Update](../README.md#update)). |
| "Connecting…" | The page joins the room. It stays when the join does not finish. With the `echo` transport, a WebSocket that does not connect gives this text or the Offline text. | Wait some seconds. If it stays, click "Test connection" and read the browser console. |
| "Live. Nobody else is here." | The page is in the room, and no other user is. | Nothing. Open the same entry as a second user to test. |
| "Live with {names}" | The page is in the room with these users. "(watching)" after a name is a watcher. | Nothing. |
| "You watch: you cannot change anything." after the names | The user is a watcher (see [The watch role](permissions.md#the-watch-role)). | To edit, the user needs Craft's permission to save the element and the co-edit permission. |
| "Slower connection" after the names | The page's WebSocket did not connect in 8 s, so the page uses the HTTP relay (see [Fallback](transports.md#fallback)). | Check the WebSocket server, the proxy and the firewall. A reload tries the WebSocket again. |
| "Offline. Your changes sync when the connection is back." | The connection to the room is down: no network, the WebSocket server is down, or a relay request failed. Also for HTTP 429: a rate limit, the limit of forwarded events, a relay room that keeps the most bytes, or more than 10 relay connections of the user in the room (see [HTTP status codes](#http-status-codes)). The page tries again and syncs the changes of both sides when it is back. | Wait. If it stays: check the network and the WebSocket server, close other tabs with the same element, and read the status of the failed requests in the browser's network panel. |
| "You do not have permission to co-edit. You edit alone." | The user does not have "Co-edit live with others" (see [Permissions](permissions.md#the-co-edit-permission)). | Give the permission. |
| "You edit alone: you do not have the co-edit permission for this section." | The user has the co-edit permission, but not the nested permission of the entry's section (see [The permission of each section](permissions.md#the-permission-of-each-section)). | Give the permission "Co-edit entries in “{section}”". |
| "You cannot join this room. You edit alone." | The join check refused the user: no permission to save the entry, draft, asset or user account, or a provisional draft (see [Join rule](permissions.md#join-rule)). Or a relay request got 401 or 419 (the Craft session ended, or the CSRF token expired), or 413 or 422 (see [HTTP status codes](#http-status-codes)). Or, with the `echo` transport, the WebSocket script (`cp-echo.js`) did not load. | Check the user's permissions. Reload the page, and sign in again. Publish the scripts again. |
| "This live session is full: you edit alone." | The room has `maxEditors` other editors (see [Editor limit](configuration.md#editor-limit)). | Reload the page when an editor left. Or raise `maxEditors`. |
| "Real-time sync is off. You edit alone." | The transport is `off`, or it is `echo` and the default broadcast connection has no Pusher protocol or no key. The console says why ("Real-time sync is off: …"). | Set the transport (see [Choose a transport](transports.md#choose-a-transport)). |

### Notices

A notice shows for 8 s. A sticky notice stays until the user closes it.

| The notice says | Cause | What to do |
|---|---|---|
| "The live session ended while this tab was hidden. Reload the page to edit live again." (sticky) | An idle tab left the room (`idleTimeout`). When it showed again, the room was not the one that it left, or the join took too long (see [Idle tabs](configuration.md#idle-tabs)). | Reload the page. Save first if the form has changes that you want to keep: the room does not have them. |
| "The live session started again without this page. Reload the page to edit live again." (sticky) | The page lost its connection, and the other members left. A new member then filled the room again from the stored content. The two documents must not merge, so the page stays out. A page that answered a new member too late also gets this notice (see [Limitations](limitations.md)). | Reload the page. |
| "This live session is full: you edit alone. Reload the page to try again." (sticky) | The page lost its connection or was idle, and another editor took its place (`maxEditors`). | Reload the page when an editor left. |
| "Your access to this room changed, so live editing stopped. Reload the page to go on." (sticky) | The user's permissions, groups or account status changed, and the join check refuses the user (see [Access that changes during a session](permissions.md#access-that-changes-during-a-session)). | Reload the page. The bar then says why the user edits alone. Give the permission back if that was an error. |
| "{name} removed you from the live session. You edit alone. You can join again later." (sticky) | A moderator removed the user. The join rule refuses the user in this room for `removalTime` minutes (default 15). | Wait for that time, then reload the page. |
| "{name} ended the live session. You edit alone. Reload the page to join again." (sticky) | A moderator ended the session for everyone (see [Moderation](permissions.md#moderation)). | Reload the page to join the room again. |
| "You ended the live session for everyone. You edit alone. Reload the page to join again." (sticky) | You are the moderator who ended the session. A moderator who edits alone gets "You ended the live session for everyone." | Reload the page to join the room again. |
| "{name} applied this draft to the entry. The draft does not exist any more, so live editing stopped." (sticky, with the link "Open the entry") | A member applied the shared draft. The form is locked, because the draft is gone. | Click "Open the entry". |
| "{name} saved the entry. You now edit the saved version." | A member saved the live entry. Each member's page goes on with the saved entry. | Nothing. |
| "{name} saved the changes of everyone in this room." | A member saved the asset or the user account. | Nothing. |
| "{name} saved this entry on another site. Fields that all sites share can have new values. Reload the page to see them." | A save on another site of the entry changed the fields that are not translatable (see [Multi-site](configuration.md#multi-site)). | Reload the page when you need the new values. |
| "{name} changed {fields} outside the live session. The fields now show the stored values." (sticky) | Somebody who is not in the room changed the element (see [Changes from outside the room](architecture.md#changes-from-outside-the-room)). The room took the stored values of these fields. | Check these fields. |
| "{name} changed this entry outside the live session. Check the fields before you save." (sticky) | The same, but the server cannot name the fields, or the page has no control for the changed values. The room keeps its values. | Compare the fields with the stored entry before you save. |
| "{name} discarded the unsaved changes. The fields show the saved entry again." | A member clicked "Discard changes" in a live entry. | Nothing. |
| "The changes of {name} no longer reach you." (sticky) | The page dropped a document update of this member: the member is a watcher, or the update changes a field that is protected for the member (see [Protected fields](permissions.md#protected-fields)). A changed browser script or an old published script on that member's page can cause it. | Ask that member to reload the page. The browser console names the member and the fields. |
| "{name} left the room. Follow mode stopped." | The member whom you followed left. | Nothing. |
| "{name} ended your claim on {field}." | A moderator ended your claim. | Nothing. You can keep the field again. |
| "The session did not end. Try again.", "{name} was not removed. Try again.", "The claim did not end. Try again." | A moderator action failed: the server could not send its message to the room (HTTP 503), or the request failed. | Try again. If it fails again, check the broadcaster and the cache store with "Test connection". |

### HTTP status codes

The plugin's actions (`actions/multiplayer/…`) answer with these codes. You find them in the browser's network panel and in the server's access log.

| Code | Where | Cause | What the page does |
|---|---|---|---|
| 401, 419 | All actions | The Craft session ended, or the CSRF token expired | A relay page edits alone ("You cannot join this room. You edit alone."). Reload and sign in again |
| 403 | `auth`, `rooms/keep`, `rooms/exit`, `relay/*` | The join rule refuses the user. With `full: true`: the room is full. With `removed`: a moderator removed the user | The page edits alone, with the text of the cause |
| 403 | `rooms/end`, `rooms/remove`, `rooms/end-claim` | The user has no moderate permission, or is no admin and the other user is an admin | The page says that the action failed |
| 404 | `rooms/end`, `rooms/remove`, `rooms/end-claim` | The room's element does not exist, or the moderator may not view it | The page says that the action failed |
| 409 | `cards/*` | Craft's lock for the user's provisional draft stayed busy for 5 s | The card list of that request does not sync. The browser console has the warning "Cannot adopt the card list" or "Cannot rebase the card list" |
| 410 | `relay/sync` | The relay connection timed out (no poll in 20 s, for example after sleep) | The page joins again and syncs |
| 413 | `relay/sync`, `rooms/exit` | The request is larger than 512 000 bytes (`rooms/exit`: 64 000 bytes). The plugin's page stays under these sizes. Your web server or PHP can also answer 413 for its own, lower limit | A relay page edits alone ("You cannot join this room. You edit alone."). Check `client_max_body_size` (nginx) and `post_max_size` (PHP): they must allow 512 KB |
| 422 | All actions | A request that is not valid: more than 500 messages in `relay/sync` (100 in `rooms/exit`), a room name that is not valid, more than 500 entries in `rooms/index` | A relay page that gets it for `relay/*` edits alone. The plugin's page does not send such requests: publish the script again |
| 429 | All actions but `config` | A rate limit for the user (see [HTTP relay](transports.md#http-relay)), the limit of 3000 forwarded events a minute, for `relay/sync` a room that keeps 64 MB of messages (see [HTTP relay](transports.md#http-relay)), or, for `relay/join`, more than 10 relay connections of the user in the room | A relay page says "Offline. Your changes sync when the connection is back." and tries again. No change is lost |
| 503 | `rooms/end`, `rooms/remove`, `rooms/end-claim` | The server could not send the message to the room | The page says that the action failed. Try again |

Many 429 answers for `relay/sync`: one user has many tabs on the relay, and each tab polls. The limit is 1200 requests a minute for each user. Raise `pollActive` and `pollQuiet`, or use a WebSocket.

### Other symptoms

| What you see | Cause and fix |
|---|---|
| The bar shows the others, but their edits do not arrive (Pusher, Soketi) | Client events are off. Pusher: turn on "Enable client events" in the app settings. Soketi: `SOKETI_DEFAULT_APP_ENABLE_CLIENT_MESSAGES=true`. Reverb: `accept_client_events_from` must not be `none`. The "Test connection" button finds this error. |
| Reverb answers every message with "Invalid message format" | Reverb rate limiting is on, and `config/reverb.php` gives the limit as strings. Cast `max_attempts` and `decay_seconds` to `int` (see [Reverb](transports.md#reverb)). |
| Edits arrive late or in bursts on a WebSocket server with its own message limit | The server limits client events more than the plugin knows. Set `clientEventRate` in `config/craft/multiplayer.php` to a lower number. |
| Members on different servers do not see each other (HTTP relay) | The cache store is not shared. Set `cacheStore` to a Redis, Memcached or database store. |
| A CKEditor field is read-only and empty for some seconds after the page opens | The page waits for the field's content from the room (see [Architecture](architecture.md#how-it-works)). With the `auto` transport, a page waits up to 8 s when the member who must send the content does not answer. |
| A field is read-only with a ring and a name | Another member edits it (soft locks) or keeps it (claims). See [Soft locks](configuration.md#soft-locks) and [Claims](configuration.md#claims). |
| Long rich text is cut after save | Craft's HTML sanitizer cuts at 20 000 bytes. See [Long rich text](configuration.md#long-rich-text). |
| Asset thumbnails in an Assets field show HTTP 403 | The public storage link is missing: run `php artisan storage:link`. This is a Craft setup step, not a plugin step. |
| "Out of sort memory" on save of a large entry (MySQL) | The entry is larger than MySQL's `sort_buffer_size` (256 KB by default). Raise `sort_buffer_size`. |
| CKEditor fails on Octane with "Failed to resolve module specifier 'ckeditor5'" | A `craftcms/ckeditor` issue on Octane. See [More than one server, and Octane](transports.md#more-than-one-server-and-octane) for the fix. |
| Each "Save" of a member shows the notice "… changed … outside the live session" to the others, and never "… saved the entry" | The request header `X-Multiplayer-Room` does not reach PHP: a proxy, a load balancer or a web application firewall removes it. Let the header pass. The page adds it to its own save, and without it the server takes the save as a change from outside the room (see [The save mark](architecture.md#the-save-mark)). No content is lost: the members load the stored values. |
| A setting from `config/craft/multiplayer.php` has no effect | The value is not valid, and the plugin uses the default value: the log has a warning that names the setting (`[multiplayer] The setting "…" is not valid`), and the `settings` check of "Test connection" shows it at each run. The plugin checks the settings in each request, but it writes the warning only one time in an hour for each setting and value, for all servers together: the first request that adds a key to the app's default cache store logs (`multiplayer:invalid-setting:…`; not the plugin's `cacheStore`, which can be the setting that is not valid). A corrected value, or another value that is not valid, logs at once. When the default cache store fails, each PHP process logs the warning one time in an hour (an Octane worker, a queue worker; with PHP-FPM, each request). With `config:cache`, run it again. |
