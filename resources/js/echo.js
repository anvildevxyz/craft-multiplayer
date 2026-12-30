// The WebSocket client: laravel-echo and pusher-js (about 90 KB). It is a script of its own
// (resources/dist/cp-echo.js), published next to the main script. Only the `echo` and `auto` transports
// load it (channels.js, loadEcho), so a page on the HTTP relay, or with co-editing off, does not.

import Echo from 'laravel-echo';
import Pusher from 'pusher-js';

window.CraftMultiplayerEcho = { Echo, Pusher };
