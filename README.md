# Multiplayer for Craft CMS

Real-time co-editing for Craft CMS 6. Several authors edit the same entry at the same time. The field content merges live, and each author sees the others.

Status: **beta**. Version 1.0.0-beta.1 is the first release.

- **Rooms:** two or more users co-edit a live entry, a shared draft, an asset or a user account.
- **Fields:** every Craft 6 field type, Matrix (inline and cards), slideouts, saves and "Apply draft".
- **Transports:** the browsers sync through Laravel broadcasting (Reverb, Pusher, Soketi or Ably), or through an HTTP relay that needs only the PHP host.
- **Presence:** avatars and the connection state at the bottom right, a caret with a name tag and a selection highlight in each text field, and a colored ring with the name on each field that someone else edits.

![A remote caret and a remote selection with names in CKEditor, and the presence bar](docs/screenshots/ckeditor.png)

## Requirements

- PHP 8.5.
- Craft CMS 6.0.0-beta.4 or later.
- A cache store with locks that all PHP workers and servers share (Redis, Memcached or the database). The HTTP relay, the write lock and the room lists use it. On one server, the `file` store also works.
- A transport. One of these:
  - The HTTP relay. It is part of the plugin and needs only the PHP host and the cache store.
  - A Laravel broadcast connection with Reverb, Pusher, Soketi (or another server with the Pusher protocol) or Ably, with client events on.
- Optional, for rich text: `craftcms/ckeditor` 6.0.0-beta.4 or later.

**CKEditor is optional.** The plugin does not require `craftcms/ckeditor`. With it (6.0.0-beta.4 or later), CKEditor fields are co-edited too; without it, all other field types are. The binding is tested with CKEditor 5 v48, the version that `craftcms/ckeditor` 6 ships. With another major version, the browser console shows a warning, and `CraftMultiplayer.status().ckeditor` gives the version.

## Quick start

After these five steps, two users edit one entry together.

### 1. Install

The package is not on Packagist. Add this repository as a Composer repository. Run these commands in the Craft project (with DDEV, put `ddev` before `composer` and `ddev exec` before `php`):

```bash
composer config repositories.multiplayer vcs https://github.com/anvildevxyz/craft-multiplayer
composer require anvildev/craft-multiplayer:^1.0.0-beta.1
php craft plugin/install multiplayer
```

`plugin/install` publishes the browser scripts to `public/vendor/anvildev/craft-multiplayer/` (`cp.js`, `cp-main.js`, `cp-echo.js`, `cp-diagnostics.js`, `cp-index.js`). The built files are in the package, so the server needs no Node.

### 2. Give the permission

Admins can co-edit at once. Each other user needs two permissions (Users → permissions → Multiplayer):

- "Co-edit live with others" (`multiplayer-coEdit`).
- Below it, "Co-edit entries in “{section}”" for each section where the user co-edits (`multiplayer-coEditSection:{section UID}`).

The user also needs Craft's own permission to save the entry. A user without these permissions edits alone, and the presence bar says why. See [Permissions](docs/permissions.md).

### 3. Choose a transport

The Transport setting (**Settings → Plugins → Multiplayer**) has the default `auto`. You need no config for a first test:

| Your setup | What `auto` does | What you do |
|---|---|---|
| No broadcast connection (`BROADCAST_CONNECTION=log` or `null`) | The pages use the HTTP relay | Nothing |
| A Reverb, Pusher, Soketi or Ably connection with its keys | The pages use the WebSocket. A page whose WebSocket does not connect in 8 s uses the HTTP relay | Turn on client events (see [Transports](docs/transports.md)) |

The other values are `echo` (WebSocket only), `http` (HTTP relay only) and `off`. For Reverb, see [Reverb in production](docs/transports.md#reverb-in-production).

To set the transport for each environment, make `config/craft/multiplayer.php`. This is the minimal file:

```php
<?php
// config/craft/multiplayer.php
return [
    'transport' => 'auto', // auto, echo, http or off
];
```

All settings and their defaults are in [Configuration](docs/configuration.md).

### 4. Check the setup

- In the control panel: **Settings → Plugins → Multiplayer**, then the button "Test connection" (admins only). It runs the server checks and then tests the connection from your browser. Each result has a fix.
- On the server: `php artisan multiplayer:check`. It runs the server checks. The exit code is 1 when a check fails.

![The results of "Test connection" on the plugin settings page](docs/screenshots/settings.png)

See [Troubleshooting](docs/troubleshooting.md) for each check.

### 5. Edit together

Open one entry in two browsers with two users. Both see the presence bar at the bottom right ("Live with {names}"), and the text that the other types.

When the bar shows another text, look it up in [What you see](docs/troubleshooting.md#what-you-see).

## After the first test

- **Long rich text:** turn off Craft's 20 000-byte limit for HTML fields if your rich text can be longer (see [Long rich text](docs/configuration.md#long-rich-text)).
- **Deploys:** publish the browser scripts after each install and update (see [Update](#update)).
- **`php artisan config:cache`:** see [The config file](docs/configuration.md#the-config-file).
- **More than one server, or Octane:** see [More than one server, and Octane](docs/transports.md#more-than-one-server-and-octane).

## Permissions

| Permission | Key | What it gives |
|---|---|---|
| Co-edit live with others | `multiplayer-coEdit` | The user joins the rooms of elements that the user may save |
| Co-edit entries in “{section}” | `multiplayer-coEditSection:{section UID}` | The user co-edits the entries of this section. It is nested in the co-edit permission |
| Watch live sessions | `multiplayer-watch` | With the setting `watchRole` on: a user who may view an element, but not save it, sees the live session and changes nothing |
| Moderate live sessions | `multiplayer-moderate` | The user ends a session for everyone, removes a member, ends a member's claim, and sees the Live sessions utility |

Admins always have all of them. The rules are in [Permissions](docs/permissions.md).

## Update

```bash
composer update anvildev/craft-multiplayer
php craft up
```

- **The published script must match the installed version.** The PHP code and the browser script change together. Craft 6 projects usually publish it again after each `composer install` and `composer update` (`php artisan craft:setup:publish` in the Composer script `post-autoload-dump`). If your project does not do this, or your deploy copies `public/` from somewhere else, run `php craft setup/publish` or `php artisan vendor:publish --tag=multiplayer --force` after each update.
- Users with an open edit page keep the old script until they reload. Update when few people edit, or ask them to reload.
- Read [CHANGELOG.md](CHANGELOG.md) before each update: it names the settings and the behavior of each version.

## Docs

- [Configuration](docs/configuration.md): the settings, `config/craft/multiplayer.php`, the editor limit, carets, author colors, anchored comments, soft locks, claims, follow mode, the co-edit scope, idle tabs, long rich text, assets and user accounts, multi-site, the Live sessions utility, the entry index presence, and the fixed limits and times.
- [Transports](docs/transports.md): `auto`, `echo`, `http`, the HTTP relay and its limits, the rate limits, the fallback, Pusher, Soketi, Ably, Reverb, data and privacy, more than one server, Octane.
- [Permissions](docs/permissions.md): the co-edit permission, the permission of each section, the watch role, the join rule, protected fields, user accounts, access that changes during a session, moderation.
- [Troubleshooting](docs/troubleshooting.md): the "Test connection" button (server and browser checks) and `php artisan multiplayer:check`, each text of the presence bar and each notice, the HTTP status codes, the cause and the fix.
- [Limitations](docs/limitations.md): the known limits of the plugin.
- [Extending](docs/extending.md): `window.CraftMultiplayer`, the field API for other plugins, `status()` and the events.
- [Architecture](docs/architecture.md): how it works, changes from outside the room, and the Craft internals that the plugin uses.
- [Plugin Store listing](docs/plugin-store.md): the text of the listing.
- [Tests](tests/README.md): the Pest suite, the unit tests, the binding tests and the end-to-end suites.

## Develop the plugin

To work on the plugin, see [CONTRIBUTING.md](CONTRIBUTING.md) (setup, build, tests) and [CONTEXT.md](CONTEXT.md) (the words of the plugin). In short, from a Craft 6 project with this repo in `plugins/craft-multiplayer`:

```bash
composer config repositories.multiplayer path ./plugins/craft-multiplayer
composer require "anvildev/craft-multiplayer:@dev" -W
php craft plugin/install multiplayer
```

The built CP scripts are in the repo, so an install needs no Node: `resources/dist/cp.js` (the loader, about 1 KB), `resources/dist/cp-main.js` (the main script, about 260 KB), `resources/dist/cp-echo.js` (the WebSocket client, laravel-echo and pusher-js, about 95 KB), `resources/dist/cp-diagnostics.js` (the "Test connection" button, about 8 KB) and `resources/dist/cp-index.js` (the entry index presence, about 5 KB). After a change to `resources/js/`, rebuild and publish it again:

```bash
npm install
npm run build
php artisan vendor:publish --tag=multiplayer --force
```

## License

Multiplayer is commercial software under the [Craft License](LICENSE.md). Copyright © Anvil Dev.
