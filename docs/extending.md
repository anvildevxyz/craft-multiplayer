# Extending

`window.CraftMultiplayer` is the plugin's browser API.

## Field types of other plugins

A field whose input keeps its value in Craft's form syncs without any code: the last change of each part of the value wins. A plugin can ask for more through `window.CraftMultiplayer.fields`:

```js
function register(multiplayer) {
    // The control edits one string: merge it character by character, as Title does.
    multiplayer.fields.text('myplugin:code-input');

    // The control has its own editor: bind it to a Yjs type of the room yourself.
    multiplayer.fields.own('myplugin:map', {
        bind(api) {
            const map = api.map(); // also api.text(), api.xmlFragment()
            if (!map.has('pin') && api.mayCreate()) {
                api.doc.transact(() => map.set('pin', api.read()), api.origin);
            }
            const onRemote = (event, transaction) => {
                if (transaction.origin !== api.origin) api.write(map.get('pin'));
            };
            map.observe(onRemote);
            // … when the editor changes: api.doc.transact(() => map.set('pin', value), api.origin)
            return () => map.unobserve(onRemote); // runs when the field or the room goes away
        },
    });
}
if (window.CraftMultiplayer) register(window.CraftMultiplayer);
else document.addEventListener('multiplayer:ready', (event) => register(event.detail), { once: true });
```

`window.CraftMultiplayer` and `multiplayer:ready` exist only on element edit pages: the plugin loads its main script there, also after an Inertia visit from another page. So keep the event listener: the event can come long after your script ran.

The component name is the control's `component` in Craft's UI payload (for example `craft:color`). `bind(api)` runs once for each control of the component in the room, also in Matrix blocks and slideouts. When the control leaves the form (a member deleted its Matrix block, Craft drew the form again), the binding calls the cleanup that `bind(api)` returned. The presence ring on the field works without code. A registration after the page opened takes effect at once. `tests/e2e/extension.mjs` tests the API.

`api` has these parts:

| Part | What it is |
|---|---|
| `path` | The control's path in the form, for example `['fields', 'location']` |
| `element()` | The field's box in the page, or `null` while Craft draws it again |
| `Y` | The plugin's Yjs. Use it, not a second copy |
| `doc`, `origin` | The room's Yjs document, and the origin of this client's transactions: pass it to `doc.transact(fn, origin)` |
| `text()`, `map()`, `xmlFragment()` | The field's own shared types |
| `mayCreate()` | `true` for the one client that fills an empty type: the seed in the first 5 s after the join, the leader of the scope after that and for later fields. The answer can change: ask again while the type is empty, for example on the next change. Never `true` when the field is protected for the user |
| `readOnly()` | `true` when the field is a [protected field](permissions.md#protected-fields) for the user. The binder must not write to the room then: the other members drop such an update |
| `read()`, `write(value)` | The value in Craft's form, which autosaves. Both do nothing when the control is gone |

## Status and events

`window.CraftMultiplayer` has these parts:

| Part | What it is |
|---|---|
| `Y` | The plugin's Yjs. Use it, not a second copy |
| `fields.text(component)` | Registers a component whose control edits one string |
| `fields.own(component, { bind(api) })` | Registers a component with its own editor. It throws a `TypeError` without `bind` |
| `session` | The session of the page's room, or `null`. It is not a stable API: use `status()` and the events |
| `status()` | The state of the session, or `null` without a session (see the table below) |

`CraftMultiplayer.status()` gives an object with these keys:

| Key | Value |
|---|---|
| `room` | The room's name |
| `ready` | `true` when the page has the room's state |
| `seed` | `true` when this page filled the room |
| `clientId` | The page's Yjs client ID |
| `transport` | `echo` (WebSocket) or `http` (HTTP relay) |
| `fallback` | `true` when the page uses the HTTP relay after a fallback |
| `ckeditor` | The CKEditor version of the page |
| `members` | The members of the room |
| `others` | The remote awareness states |
| `leader` | `true` when this page is the leader of the page scope |
| `waiting` | The paths of the fields that wait for their content |
| `fields` | The bound CKEditor fields, each with `field` and `mismatches` (differences between the editor and Yjs) |
| `form` | The status of the form binding |
| `slideouts` | The open slideouts, each with `scope` and `form` |

Events on `document`:

| Event | `event.detail` | When |
|---|---|---|
| `multiplayer:ready` | `window.CraftMultiplayer` | The main script loaded |
| `multiplayer:session-start` | The session | The page starts a session for a room |
| `multiplayer:session-end` | The session | The session ends |
| `multiplayer:status` | `{ room, state }`. At the start also `mode`. When the join ends also `seed` | The state of the connection changes. The states are `connecting`, `ready`, `offline`, `error`, `local`, `denied`, `deniedSection` and `full`: the same states as the texts of the presence bar (see [The presence bar](troubleshooting.md#the-presence-bar)) |
| `multiplayer:members` | `{ room, members }` | The members of the room change |

- Debug log: `localStorage['multiplayer:debug'] = '1'` (then reload) logs the join, the answers and the repairs to the browser console.
- `CraftMultiplayer.testing` is not an API. It has the hooks of the plugin's end-to-end suites, it exists only with the debug flag, and it can change in any version. Do not use it.

The plugin has no PHP API for other plugins. Its moderator actions go into Craft's activity log (see [Moderation](permissions.md#moderation)).
