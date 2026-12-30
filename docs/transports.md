# Transports

## Choose a transport

The plugin syncs over one of two channels. The Transport setting selects it:

| Value | Channel | Needs |
|---|---|---|
| `auto` (default) | WebSocket if the default broadcast connection (`BROADCAST_CONNECTION`) has the driver `reverb`, `pusher` or `ably` and a key, else the HTTP relay (the server then sends nothing to the broadcaster). A page whose WebSocket does not connect uses the relay (see [Fallback](#fallback)) | A cache store with locks, for the relay |
| `echo` | WebSocket only (Reverb, Pusher, Soketi or Ably). With another broadcast connection, each user edits alone | A broadcaster with the Pusher protocol, with client events on |
| `http` | The HTTP relay: browsers poll Craft | Nothing but the PHP host and a cache store |
| `off` | No sync: each user edits alone | — |

Soketi and other self-hosted servers with the Pusher protocol use the `pusher` driver. To check the choice, use the "Test connection" button or `php artisan multiplayer:check` (see [Troubleshooting](troubleshooting.md#test-the-setup)).

## HTTP relay

The HTTP relay works on every host. It is the slower channel: about 0.5 s from a keystroke to the other screen.

- **Polls:** each browser sends its messages and gets the others' messages in one request, every 300 ms while the room is active and every 1500 ms while it is quiet (`pollActive`, `pollQuiet`).
- **Store:** the relay keeps messages for 2 minutes in Laravel's cache (`cacheStore`, default: the app's default store). It uses a cache lock for each room, so use a store with locks.
- **Cache items:** a room keeps its batches in a ring buffer of 512 keys, so the number of cache items stays limited on every store. On the `database` store, Craft's garbage collection also deletes the plugin's expired items: that store deletes an expired item only when it is read again.
- **An empty room** deletes its batches and its member list: at the leave of the last member (also when the others timed out), or at the next join after all members timed out. It keeps its message counter, a small item. A room that nobody opens again keeps the files of its last session on the `file` store (at most 512 batch files).
- **On more than one server, the store must be shared** (Redis, Memcached, database): with `file`, members on different servers never see each other.

**Longer waits:** two waits follow the transport that the room uses at that moment (`transport.relay()`, read when a wait starts). A member that opens a slideout with empty fields waits 3 s before it fills them (300 ms when all members are on the WebSocket). A member that is not the leader keeps its own repair of a CKEditor field (a table cell) until the leader's repair arrives, and writes its own after at most 8 s (2 s on the WebSocket) when none arrives. The 8 s stay with the relay: a leader on the relay needs two polls to get the change and to send its repair, so its repair can take more than 2 s. With `http`, the waits are always the long ones. See [Times](configuration.md#times) for the numbers.

**A new page and a slow page:** the answer of `relay/join` names the other pages on the relay (`others`: how many, and the seconds since the newest request of one of them). The member list does not show a second tab of the same user, and a hidden tab polls only every 2 × `pollQuiet`. While such a page still polls (its newest request is not older than 2 × `pollQuiet` + 5 s), the new page waits for its answer before it fills the room from its own form: 12 s at most, or 3 × `pollQuiet` + 4 s when that is more (34 s with a `pollQuiet` of 10 s). The presence bar says "Connecting…" in that time. When no answer comes in that time (the other page is on a laptop that the user closed a moment ago), the page fills the room and is ready. The same applies to a page whose leave request was lost: after a reload, the new page then waits for its own earlier connection (this is rare: the leave is a `keepalive` request). A room with no other page is ready after 1.5 s. See [Slow pages on the HTTP relay](architecture.md#slow-pages-on-the-http-relay) for the rule.

**A second tab on the WebSocket:** a WebSocket server does not name the connections of a user. The tabs of one browser tell each other that they are in a room (a `BroadcastChannel`, no setting). A new tab then waits up to 12 s for the answer of a tab that is ready, as on the relay. A room with no other page is ready after 1.5 s. For a page of the same user in another browser, see [Limitations](limitations.md#joins-and-rooms).

Limits of the relay:

- **Request size:** a `relay/sync` request carries at most 500 messages (422 for more) and 512 000 bytes (413 for more: the request body, and the messages as JSON, also in a request that is not JSON). The plugin's page stays under both: it sends at most 400 messages and 400 000 bytes in one request, and the rest waits for the next request. So only a changed script gets these answers. A page that gets 413 or 422 stops live editing, and its presence bar says "You cannot join this room. You edit alone."
- **Answer size:** a poll answer carries about 1 MB of messages. The rest comes with the next poll.
- **Connections:** a user has at most 10 connections in one room, one for each tab (the mirror connection of a WebSocket page counts too). The next `relay/join` gets 429. The page's presence bar says "Offline. Your changes sync when the connection is back.", and the page tries again (after 1, 2, 4 and 8 s, then every 10 s) until a tab of the user leaves.
- **Stored size of a room:** the relay keeps each batch of messages for 2 minutes in the cache store. One room keeps at most 64 MB of members' messages (`Relay::MAX_ROOM_BYTES`). A `relay/sync` request with messages for a room at this limit gets 429 before the relay takes them; the page says "Offline. Your changes sync when the connection is back." and sends them again later, when batches expired. Polls without messages and server messages are not refused. The server reads the count before the request and writes it with the batch, so requests at the same moment can go over the limit by their own size (at most 512 000 bytes each). A room far below the limit is normal: a full sync of a large document has a few megabytes.
- **Forwarded events:** with the `auto` transport and a WebSocket, the server forwards at most 3000 events a minute for each user from the relay to the WebSocket (each event is one call to the broadcaster). A `relay/sync` request over this limit gets 429 before the relay takes its messages, and the page sends them again later. The last messages of a WebSocket page that leaves (`rooms/exit`) count against the same limit.
- **A member that is behind:** a member that missed more than 400 batches, or batches older than 2 minutes, gets a reset and syncs the full state again.
- **A connection that is gone:** a request with a connection that timed out gets 410, and the page joins again.

All plugin actions read the session without saving it, as Craft's own polled actions do: an open tab does not keep the session alive, and no action takes the page's queued notices. All limits with their code are in [Fixed limits and times](configuration.md#fixed-limits-and-times).

Rate limits of the plugin actions, for each user (for a guest: for each IP address):

| Limit | Requests a minute | Actions |
|---|---|---|
| `multiplayer-relay` | 1200 | `relay/join`, `relay/sync`, `relay/leave`, `relay/peek`, `rooms/exit` |
| `multiplayer-join` | 60 | The join checks of a WebSocket page (`auth`, `rooms/keep`), and `diagnostics` (the "Test connection" button) |
| `multiplayer-cards` | 120 | `cards/adopt`, `cards/rebase`, `rooms/stored` |
| `multiplayer-moderate` | 60 | `rooms/end`, `rooms/remove`, `rooms/end-claim` |
| `multiplayer-index` | 60 | `rooms/index` (the entry index presence) |
| `multiplayer-comments` | 60 | `comments` (a new anchored comment), as Craft's own comment routes |
| `multiplayer-anchors` | 240 | `comments/anchors` |

`GET config` has no rate limit. A request over a limit gets 429. A relay page then says "Offline. Your changes sync when the connection is back." and tries again. The 1200 relay requests are for all tabs of a user: see `pollActive` in [Settings](configuration.md#settings).

`rooms/exit` takes at most 100 messages (422 for more) and 64 000 bytes (413 for more).

## Fallback

The fallback works with `auto` only. A proxy or firewall can block WebSockets for one user, and a WebSocket server can be down. When a page's WebSocket does not connect in 8 s, the page uses the HTTP relay for the rest of the page visit, and its presence bar says "Slower connection". The other users stay on the WebSocket, and the server bridges the two:

- The server forwards each message of a relay page to the WebSocket room, as the server event `multiplayer.relay` (at most 9000 bytes each, in order).
- A WebSocket page asks the relay who fell back when it joins (`relay/peek`), and listens for forwarded messages. While relay members are there, it also sends its own messages to the relay (a "mirror" connection, which the server does not forward again). It stops the mirror 60 s after the last message from a relay member.
- So each forwarded message costs one broadcast from PHP, and each WebSocket page polls the relay while a relay member is in the room. With Pusher or Ably, forwarded messages count as server messages in your plan.

**Waits:** a page that fell back uses the long waits from that moment (3 s and 8 s, see "Longer waits" in [HTTP relay](#http-relay)). The WebSocket pages use the long waits while they know of a relay member, and the short waits again after the relay member left (60 s after its last message).

A page never switches back to the WebSocket: the next page visit tries it again. With `echo`, a page whose WebSocket fails edits alone.

## Pusher

Pusher is hosted: there is no server to run. Laravel's `pusher` broadcast driver needs the package `pusher/pusher-php-server`: run `composer require pusher/pusher-php-server`. Set the broadcast connection to `pusher` with the app keys from the Pusher dashboard, and turn on **"Enable client events"** in the app settings: the plugin sends edits as client events. Pusher allows 10 client events per second for each connection. The plugin sends at most 8 a second, with the same time between two messages, and merges the edits that wait. `clientEventRate` sets another limit.

## Soketi and other servers with the Pusher protocol

These servers are self-hosted. Use the `pusher` driver (it needs the package `pusher/pusher-php-server`, see [Pusher](#pusher)) with the server's `host`, `port` and `scheme`, and turn on client messages (Soketi: `SOKETI_DEFAULT_APP_ENABLE_CLIENT_MESSAGES=true`). A `pusher.com` host (Laravel's default is the REST host `api-<cluster>.pusher.com`) means Pusher's cloud, and the browser then gets only the cluster. When the browser reaches the server at another address than PHP does (Docker: PHP `soketi:6001`, browser `wss://example.test:6001`), set `clientHost`, `clientPort` and `clientScheme` in `config/craft/multiplayer.php`. With the `pusher` driver, the plugin sends at most 8 client events a second; when your server allows more, set `clientEventRate`. The plugin is tested with Soketi 1.6.

## Ably

Ably is hosted. The plugin uses Ably's Pusher protocol adapter. Use Laravel's `ably` broadcast connection (`ABLY_KEY`, and `composer require ably/ably-php` for the server messages), and in the Ably dashboard turn on the Pusher protocol support and the `presence:` namespace. The browser gets Echo's Pusher connector on `realtime-pusher.ably.io` with the public part of the key; the secret part stays on the server. The plugin sends at most 12 client events a second. **The plugin is not tested against a live Ably app.** `tests/Feature/ConfigTest.php` tests the config. If Ably's adapter does not add the sender's `user_id` to client events, carets fall back to the name in the message.

## Reverb

Reverb is a self-hosted WebSocket server. Without Reverb rate limiting, the plugin has no limit for client events. If Reverb rate limiting is on (`REVERB_APP_RATE_LIMITING_ENABLED`), the plugin reads the limit (`REVERB_APP_RATE_LIMIT_MAX_ATTEMPTS` for each `REVERB_APP_RATE_LIMIT_DECAY_SECONDS`) and sends 2 messages a second less, at least 1: Reverb counts pings too. Cast the two numbers to `int` in `config/reverb.php`: Laravel's rate limiter gets them as strings from `.env`, fails, and Reverb then answers every message with "Invalid message format".

```php
'max_attempts' => (int) env('REVERB_APP_RATE_LIMIT_MAX_ATTEMPTS', 60),
'decay_seconds' => (int) env('REVERB_APP_RATE_LIMIT_DECAY_SECONDS', 60),
```

To test the Pusher limit without a Pusher account, see [Slow machines and rate limits](../tests/README.md#slow-machines-and-rate-limits).

### Reverb in production

Reverb is a long-running PHP process. Set it up once on the server:

1. **Install:** `php artisan install:broadcasting --reverb --without-node -n`. This adds `config/reverb.php`, the `REVERB_*` values in `.env` and `BROADCAST_CONNECTION=reverb`. The plugin reads the client options from the default broadcast connection, and it has its own channel auth endpoint: `channels:` in `bootstrap/app.php` is not needed.
2. **Run it with a process manager** (Supervisor, systemd): `php artisan reverb:start --host=127.0.0.1 --port=8080`. The manager starts it again after a crash. After each deploy, run `php artisan reverb:restart`. Each open edit page keeps one connection: give the process enough open files (`ulimit -n`).
3. **TLS:** let your web server (Nginx, Caddy) end TLS and forward the WebSocket upgrade on `/app` and `/apps` to `127.0.0.1:8080`. In `.env`: `REVERB_HOST` the public host name, `REVERB_PORT=443`, `REVERB_SCHEME=https`.
4. **PHP and the browser at different addresses:** PHP sends the server messages (save notices, the fallback bridge) to `REVERB_HOST`, `REVERB_PORT` and `REVERB_SCHEME`. If PHP must use the internal address (`127.0.0.1:8080`, `http`), set these for PHP, and set `clientHost`, `clientPort` and `clientScheme` in `config/craft/multiplayer.php` to the public address for the browser.
5. **Check `config/reverb.php`:**
   - `accept_client_events_from` must not be `none`: the plugin sends edits as client events. The default `members` is correct.
   - `allowed_origins` must include the control panel host (the default `['*']` allows all).
   - `max_message_size` must be 10 000 or more (the default). The plugin keeps each message under 10 KB.
   - Rate limiting: cast `max_attempts` and `decay_seconds` to `int` (see [Reverb](#reverb)), and keep `terminate_on_limit` off. The plugin reads the limit and stays under it.
6. **More than one Reverb server:** turn on Reverb's scaling (see [More than one server, and Octane](#more-than-one-server-and-octane)).

### Reverb in DDEV

With Laravel Reverb in DDEV:

```bash
ddev exec php artisan install:broadcasting --reverb --without-node -n
```

Then run Reverb as a DDEV daemon and expose it with TLS, in `.ddev/config.reverb.yaml`:

```yaml
web_extra_daemons:
  - name: reverb
    command: "php artisan reverb:start --host=0.0.0.0 --port=8080"
    directory: /var/www/html
web_extra_exposed_ports:
  - name: reverb
    container_port: 8080
    http_port: 8081
    https_port: 8080
```

In `.env`, set `REVERB_HOST` to the DDEV hostname and `REVERB_SCHEME=https`, then `ddev restart`. Without a Pusher-protocol broadcaster, the `auto` transport uses the HTTP relay (see [Choose a transport](#choose-a-transport)).

## Data and privacy

The messages of a room carry this data:

| Data | Where in the messages |
|---|---|
| Field content: the text and the values that members type or change (Yjs updates) | `upd`, `sync` and their parts |
| User ID and user name of each member | the presence data of the channel (or of the relay), awareness, the name tags |
| Selection: the focused field and the caret or selection in it | awareness (`aw`) |
| User ID and name (the full name, or the username of a user without one) of the user who saved, applied or discarded, the paths of changed fields, a link to the entry, the new IDs of cards and nested entries | server messages (`saved`, `applied`, `discarded`, `outside`) |
| User ID of a user who lost access or whom a moderator removed; user ID and name of the moderator; for a claim, the user ID of its holder, the field key, its scope and its start | server messages (`revoked`, `ended`, `removed`, `claim-ended`) |
| The ID of an element whose anchored comments changed (no comment text) | server message `comments` |

Where the data goes, for each transport:

- **Pusher, Ably** (hosted): all of this data passes through the provider's servers. TLS protects it on the network, but the provider can read it: the plugin does not use end-to-end encrypted channels. Use a hosted service only if your content may leave your own servers.
- **Reverb, Soketi and other self-hosted Pusher-protocol servers**: the data stays on servers that you run.
- **HTTP relay**: the data stays on your site's servers. The relay keeps each batch of messages for 2 minutes in the plugin's cache store (`cacheStore`), and each member's user ID and name while the member polls (at least 20 s after the last poll).
- **Every transport**: the server never stores the shared document. Craft stores only what the members autosave or save, as without the plugin.
- **The cache store** (`cacheStore`) holds the plugin's room lists, with user IDs, user names and room names:
  - The active rooms, the rooms that each user joined and the protected fields of each member: 12 hours after the last join.
  - The revoked users of each room: 12 hours after a revoke. A removal by a moderator stays until its end (up to 24 hours with `removalTime`), with the moderator's ID and name.
  - The recent joins of each room, with the presence data of each user: 45 minutes.
- **The database:** with anchored comments on, the plugin's table `multiplayer_comment_anchors` keeps the quoted text of each comment and up to 32 characters before and after it, until Craft deletes the comment. Each moderator action is an entry in Craft's activity log: the moderator, the element, the room name, and the removed user's ID and name (for a claim: the holder's user ID, the field key and the scope).

## More than one server, and Octane

- **Cache store:** the HTTP relay and the write lock keep their state in a cache store. With more than one web server, all servers must share it: use `redis`, `database` or `memcached`, not `file` or `array`. Set it with `cacheStore` in `config/craft/multiplayer.php` if the app's default store is not shared.
- **Reverb:** with more than one Reverb server, turn on Reverb's scaling (`REVERB_SCALING_ENABLED=true`, a shared Redis). Pusher, Ably and the HTTP relay need nothing.
- **Octane:** the plugin keeps no state between requests. `Rooms` is a singleton with only the list of broadcasters it registered its channels with; the save listener and the draft card handler are `scoped`, so Octane resets them after each request; the write lock always releases its lock. A worker keeps the plugin instance, but the plugin reads its settings again at the start of each request (Craft resets the project config then), so a change on the settings page applies at once on every worker and server, with no `octane:reload`.
- **Tested setup:** two Octane servers (RoadRunner 3.4, 2 workers each) with the `database` cache store, A on one server and B on the other, on Reverb and on the HTTP relay (`tests/e2e/multiserver.mjs`: join, edits in both directions, typing at the same time, the save message from the other server; `tests/e2e/octane-settings.mjs`: a settings change on both servers at once). The large suites also pass on one Octane server (see [End-to-end suites](../tests/README.md#end-to-end-suites)).
- **CKEditor on Octane:** `craftcms/ckeditor` 6.0.0-beta.4 registers its import map (`ckeditor5` → its build) in its `boot()`, only when the request is a control panel request. Octane boots once per worker, and Craft resets the page's head HTML for each request, so no page gets the import map, and CKEditor fails with "Failed to resolve module specifier 'ckeditor5'". Register the map again in your app's `AppServiceProvider::boot()`:

  ```php
  Event::listen('Laravel\Octane\Events\RequestReceived', function ($event): void {
      if ($event->sandbox->make('request')->isCpRequest()) {
          $event->sandbox->make(\CraftCms\Ckeditor\Support\CkeditorAssets::class)->registerImportMap();
      }
  });
  ```
- **Queue:** the plugin uses no queue jobs. Save messages go out after the response (`defer()`).
