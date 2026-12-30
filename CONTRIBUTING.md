# Contributing

Read [CONTEXT.md](CONTEXT.md) first: it defines the words of this plugin (room, member, seed, leader,
relay, …). Use them in code, comments, commits and issues.

## Set up

You need PHP 8.5, Composer, Node 24 and a Craft 6 project (`craftcms/cms` 6.0.0-beta.4 or later) with a
MySQL database. Clone this repo into the project's `plugins/` folder:

```bash
cd <craft-6-project>/plugins
git clone https://github.com/anvildevxyz/craft-multiplayer.git craft-multiplayer
cd ..
composer config repositories.multiplayer path ./plugins/craft-multiplayer
composer require "anvildev/craft-multiplayer:@dev" -W
php craft plugin/install multiplayer
```

In DDEV, put `ddev` before `composer` and `ddev exec` before `php`. Then, in the plugin folder:

```bash
composer install            # the plugin's dev dependencies: Pest, Testbench, craftcms/ckeditor
npm ci
npx playwright install chromium
```

For a live room you need a transport: the HTTP relay works without more setup; for Reverb see
[Reverb in DDEV](docs/transports.md#reverb-in-ddev).

## Build

The browser script is in `resources/js`. Craft serves the bundles in `resources/dist`, and they are in
git. After each change in `resources/js`:

```bash
npm run build               # the five bundles in resources/dist
```

The build makes five bundles: `cp.js` (the loader), `cp-main.js` (the main script), `cp-echo.js` (the WebSocket
client), `cp-diagnostics.js` (the "Test connection" button) and `cp-index.js` (the entry index presence).
Commit the rebuilt `resources/dist` files with the source change. `npm run dev` builds without minifying
and watches the files.

The GitHub workflow (`.github/workflows/ci.yml`) runs only when someone starts it by hand. Run the tests
below before each merge.

## Test

| Command | What it runs | Needs |
|---|---|---|
| `npm run test:unit` | every `tests/unit/*.test.mjs` file (Node, no browser) | Node |
| `npm run test:cases` | fixed two-editor cases of the CKEditor binding (`tests/binding`) | Chromium, `composer install` |
| `npm run fuzz`, `npm run fuzz:nested` | random concurrent edits in two editors | Chromium, `composer install` |
| `tests/run.sh pest` | the Pest suite (`tests/Feature`) on a fresh Craft install in the database `multiplayer_test` | PHP 8.5, MySQL |
| `tests/run.sh setup`, then `tests/run.sh all` | every end-to-end suite (`tests/e2e`) on the project's site | a running site, `E2E_PASSWORD` |

[tests/README.md](tests/README.md) explains the end-to-end runner, its variables and the test users. The
end-to-end fixtures reset the test entry and its drafts: use a project only for tests.

## Changes

- One topic for each pull request.
- Write a test first where you can: a unit test for browser logic, a Pest test for PHP, an end-to-end
  suite for a flow in the control panel.
- Each pull request that changes behavior adds an entry to `CHANGELOG.md` under the newest version
  heading, in `### Added`, `### Changed` or `### Fixed`. Keep it to one or two sentences, in the words of
  `CONTEXT.md`, without class names. One feature has one entry: add to the entry of a feature that the
  version already lists. A fix of a bug that no release had gets no entry. The heading says
  "Unreleased" until the release (see the comment at the top of `CHANGELOG.md`).
- PHP: namespace `Anvildev\Multiplayer` (PSR-4, `src/`), Craft 6 style (Laravel, no Yii).
- Texts that users see go through `t()` (browser) or Craft's `t(…, category: 'multiplayer')` (PHP).
  Add each new text to `lang/de/multiplayer.php`: `tests/unit/translations.test.mjs` checks it.
- A new migration in `database/migrations/` needs a higher `Multiplayer::$schemaVersion`: Craft runs a
  plugin's migrations on an update only when its schema version is higher. Add the migration with its
  version to `tests/Feature/MigrationsTest.php`.
