<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Diagnostics;

use Anvildev\Multiplayer\Multiplayer;
use Anvildev\Multiplayer\Relay\Relay;
use Anvildev\Multiplayer\Rooms\ClientConnection;
use Anvildev\Multiplayer\Rooms\RoomMessages;
use Anvildev\Multiplayer\Settings;
use Composer\InstalledVersions;
use Composer\Semver\Semver;
use CraftCms\Cms\Cms;
use Illuminate\Contracts\Cache\LockProvider;
use InvalidArgumentException;
use RuntimeException;
use Throwable;

use function CraftCms\Cms\t;

/**
 * The server checks of the setup: the "Test connection" button of the plugin settings
 * (DiagnosticsController) and the console command `multiplayer:check` (CheckCommand) run them.
 * docs/troubleshooting.md lists each check with its fix.
 *
 * A check that does not apply to the settings (for example the broadcaster keys with the HTTP relay)
 * gets `skip`, and its message says why. The messages and the fixes are in the language of the request
 * (self::t()); the console command prints them in the app's language.
 */
class Diagnostics
{
    /** The checks, in the order of the results. */
    public const array CHECKS = ['settings', 'transport', 'broadcaster', 'rateLimit', 'cache', 'relay', 'versions'];

    /**
     * The versions that the plugin is tested with (Composer constraints). Another version gets a warning:
     * it can work.
     */
    public const array TESTED = [
        'craftcms/cms' => '6.0.0-beta.4 || 6.0.0-beta.7',
        'craftcms/ckeditor' => '6.0.0-beta.4',
    ];

    /** A relay round trip that takes longer than this (milliseconds) gets a warning. */
    public const int SLOW_RELAY_MS = 500;

    /**
     * The relay room of the server check. No page can join it (Rooms::parse() refuses the name), and
     * each run leaves only the room's message counter.
     */
    public const string RELAY_ROOM = 'multiplayer.diagnostics.server';

    /** The env variables of the keys of each driver, for the fixes. */
    private const array KEY_VARIABLES = [
        'reverb' => 'REVERB_APP_KEY, REVERB_APP_SECRET, REVERB_APP_ID',
        'pusher' => 'PUSHER_APP_KEY, PUSHER_APP_SECRET, PUSHER_APP_ID',
        'ably' => 'ABLY_KEY',
    ];

    /**
     * Runs all checks, or the one with the name $check.
     *
     * @return list<CheckResult>
     *
     * @throws InvalidArgumentException for an unknown check
     */
    public function run(?string $check = null): array
    {
        if ($check !== null && ! in_array($check, self::CHECKS, true)) {
            throw new InvalidArgumentException(self::t('Unknown check “{check}”. The checks: {checks}.', ['check' => $check, 'checks' => implode(', ', self::CHECKS)]));
        }

        $results = [];
        foreach ($check === null ? self::CHECKS : [$check] as $name) {
            try {
                $result = match ($name) {
                    'settings' => $this->settings(),
                    'transport' => $this->transport(),
                    'broadcaster' => $this->broadcaster(),
                    'rateLimit' => $this->rateLimit(),
                    'cache' => $this->cache(),
                    'relay' => $this->relay(),
                    'versions' => $this->versions(),
                };
            } catch (Throwable $e) {
                $result = CheckResult::fail(self::t('The check stopped with an error: {error}', ['error' => $e->getMessage()]), self::t('Read the error, and the log in storage/logs.'));
            }
            $results[] = $result->named($name);
        }

        return $results;
    }

    /** @param  list<CheckResult>  $results */
    public static function failed(array $results): bool
    {
        return in_array(CheckResult::FAIL, array_column($results, 'status'), true);
    }

    /**
     * A text of the checks in the user's language. The values go in as strings: the message format
     * would write a number in the form of the language (1,500).
     *
     * @param  array<string, string|int>  $values  the values of the text's {placeholders}
     */
    private static function t(string $message, array $values = []): string
    {
        return t($message, array_map(strval(...), $values), category: 'multiplayer');
    }

    /** The settings that were not valid: the plugin uses their default values (Settings::sanitize()). */
    private function settings(): CheckResult
    {
        $reset = Multiplayer::settings()->resetSettings();
        if ($reset === []) {
            return CheckResult::pass(self::t('Each setting has a valid value.'));
        }
        $list = implode(' ', array_map(fn (string $name, string $message) => "$name: $message", array_keys($reset), $reset));

        return CheckResult::warn(
            self::t('These settings have a value that is not valid, so the plugin uses their default values. {settings}', ['settings' => $list]),
            self::t('Correct the values in config/craft/multiplayer.php and its env variables, or save the plugin settings again.'),
        );
    }

    /** The Transport setting against the broadcast connection. */
    private function transport(): CheckResult
    {
        $transport = Multiplayer::settings()->transport;
        if (! in_array($transport, Settings::TRANSPORTS, true)) {
            return CheckResult::fail(
                self::t('The Transport setting is “{transport}”. The plugin does not know this value, so co-editing is off.', ['transport' => $transport]),
                self::t('Set Transport to one of these values: {values}. Check config/craft/multiplayer.php and its env variable.', ['values' => implode(', ', Settings::TRANSPORTS)]),
            );
        }
        if ($transport === 'off') {
            return CheckResult::warn(
                self::t('The Transport setting is “off”: each user edits alone.'),
                self::t('Set Transport to Automatic, WebSocket or HTTP relay in the plugin settings, or remove the override in config/craft/multiplayer.php.'),
            );
        }
        if ($transport === 'http') {
            return CheckResult::pass(self::t('The HTTP relay: the browsers poll Craft. No WebSocket server is necessary.'));
        }

        [$name, $driver] = $this->connection();
        $connection = ['name' => $name, 'driver' => $driver ?? self::t('no driver')];
        if (ClientConnection::options() !== null) {
            return CheckResult::pass($transport === 'auto'
                ? self::t('The WebSocket on the broadcast connection “{name}” ({driver}), with the HTTP relay as a fallback.', $connection)
                : self::t('The WebSocket on the broadcast connection “{name}” ({driver}).', $connection));
        }
        if ($transport === 'auto') {
            return CheckResult::pass(self::t('The broadcast connection “{name}” ({driver}) has no Pusher protocol or no key, so the pages use the HTTP relay.', $connection));
        }

        return CheckResult::fail(
            self::t('The Transport setting is “echo” (WebSocket only), but the broadcast connection “{name}” ({driver}) has no Pusher protocol or no key. Nobody can co-edit.', $connection),
            self::t('Set BROADCAST_CONNECTION to a Reverb, Pusher, Soketi or Ably connection with its keys (config/broadcasting.php), or set Transport to Automatic or HTTP relay.'),
        );
    }

    /** The keys of the broadcast connection, and the address that the browsers use. */
    private function broadcaster(): CheckResult
    {
        [$name, $driver, $connection] = $this->connection();
        // `echo` needs the WebSocket: a connection without its key fails here. With `auto`, the pages
        // use the HTTP relay then, and the transport check says so.
        $needed = Multiplayer::settings()->transport === 'echo' && in_array($driver, RoomMessages::SOCKET_DRIVERS, true);
        if (! $needed && ! RoomMessages::hasSocket()) {
            return CheckResult::skip(self::t('Not used: the transport does not use a WebSocket.'));
        }

        $fix = self::t('Set {variables} in .env (config/broadcasting.php reads them).', ['variables' => self::KEY_VARIABLES[$driver]]);
        if ($driver === 'ably') {
            if (preg_match('/^[^:]+:.+$/', (string) ($connection['key'] ?? '')) !== 1) {
                return CheckResult::fail(self::t('The broadcast connection “{name}” has no key. An Ably key has the form “public:secret”.', ['name' => $name]), $fix);
            }
        } else {
            $missing = array_filter(['key', 'secret', 'app_id'], fn (string $key) => empty($connection[$key]));
            if ($missing !== []) {
                return CheckResult::fail(self::t('The broadcast connection “{name}” has no {missing}.', ['name' => $name, 'missing' => implode(', ', $missing)]), $fix);
            }
        }

        // The address from the config endpoint: what the browsers connect to.
        $echo = ClientConnection::options()['echo'] ?? [];
        if (! isset($echo['wsHost']) && ! isset($echo['cluster'])) {
            return CheckResult::fail(
                self::t('The broadcast connection “{name}” ({driver}) has no host for the browsers.', ['name' => $name, 'driver' => $driver]),
                self::t('Set {variable} in .env (the `host` option in config/broadcasting.php), or the setting clientHost in config/craft/multiplayer.php.', ['variable' => strtoupper($driver).'_HOST']),
            );
        }
        $where = isset($echo['wsHost'])
            ? ($echo['forceTLS'] ? 'wss' : 'ws')."://{$echo['wsHost']}:{$echo['wsPort']}"
            : self::t('Pusher (cluster {cluster})', ['cluster' => $echo['cluster']]);

        return CheckResult::pass(self::t('The broadcast connection “{name}” ({driver}) has its keys. The browsers connect to {where}.', ['name' => $name, 'driver' => $driver, 'where' => $where]));
    }

    /** The limit of client events of the WebSocket server. */
    private function rateLimit(): CheckResult
    {
        $options = ClientConnection::options();
        if (! RoomMessages::hasSocket() || $options === null) {
            return CheckResult::skip(self::t('Not used: the transport does not use a WebSocket.'));
        }

        [, $driver, $connection] = $this->connection();
        $rate = ['rate' => $options['limits']['rate']];
        if (Multiplayer::settings()->clientEventRate !== null) {
            return CheckResult::pass(self::t('The setting clientEventRate: each page sends at most {rate} messages a second.', $rate));
        }
        if ($driver === 'pusher') {
            return CheckResult::pass(self::t('Pusher allows 10 client events a second for each connection. Each page sends at most {rate}. (A self-hosted server with the Pusher protocol, such as Soketi, can allow more.)', $rate));
        }
        if ($driver === 'ably') {
            return CheckResult::pass(self::t('Each page sends at most {rate} messages a second (Ably’s limit for one connection is 15 on some plans).', $rate));
        }

        $limit = RoomMessages::reverbLimit((string) $connection['key']);
        if ($limit === null) {
            return CheckResult::pass(self::t('Reverb has no rate limit for this app.'));
        }
        if ($limit < 10) {
            return CheckResult::warn(
                self::t('Reverb’s rate limit allows {limit} messages a second for each connection, and pings count too. Each page sends at most {rate}, so fast typing gets to the others later.', $rate + ['limit' => $limit]),
                self::t('Increase rate_limiting.max_attempts of the app in config/reverb.php (REVERB_APP_RATE_LIMIT_MAX_ATTEMPTS), or turn rate limiting off.'),
            );
        }

        return CheckResult::pass(self::t('Reverb’s rate limit allows {limit} messages a second for each connection. Each page sends at most {rate}.', $rate + ['limit' => $limit]));
    }

    /** The plugin's cache store: a write and a read, locks, and a store that all servers share. */
    private function cache(): CheckResult
    {
        $name = Multiplayer::cacheStoreName();
        $driver = (string) config("cache.stores.$name.driver");
        $cache = Multiplayer::cache();

        $key = 'multiplayer:diagnostics:'.bin2hex(random_bytes(6));
        $value = bin2hex(random_bytes(6));
        $cache->put($key, $value, 10);
        $read = $cache->get($key);
        $cache->forget($key);

        $store = ['name' => $name, 'driver' => $driver];
        $fix = self::t('Set CACHE_STORE (config/cache.php) or the setting cacheStore (config/craft/multiplayer.php) to a store that all servers share: redis, database or memcached.');
        if ($read !== $value) {
            return CheckResult::fail(self::t('The cache store “{name}” ({driver}) did not keep a value.', $store), self::t('Check the connection of the store.').' '.$fix);
        }
        if (! $cache->getStore() instanceof LockProvider) {
            return CheckResult::fail(self::t('The cache store “{name}” ({driver}) has no locks. The relay and the entry write lock need them: two requests at the same time can lose a message.', $store), $fix);
        }
        if ($driver === 'array') {
            return CheckResult::fail(self::t('The cache store “{name}” ({driver}) keeps nothing after the request. The relay, the join checks and the write lock do not work.', $store), $fix);
        }
        if ($driver === 'file') {
            return CheckResult::warn(self::t('The cache store “{name}” ({driver}) works, but other servers do not share it.', $store), self::t('Ignore this with one server. With more than one server:').' '.$fix);
        }

        return CheckResult::pass(self::t('The cache store “{name}” ({driver}) keeps values and has locks.', $store));
    }

    /**
     * A message through the HTTP relay, from one test connection to another, and its time. It calls the
     * relay store directly: the browser checks test the HTTP requests.
     */
    private function relay(): CheckResult
    {
        if (! in_array(Multiplayer::settings()->transport, ['auto', 'http'], true)) {
            return CheckResult::skip(self::t('Not used: the transport does not use the HTTP relay.'));
        }

        $relay = app(Relay::class);
        $token = bin2hex(random_bytes(6));
        $joins = [];
        $answer = ['messages' => []];
        $start = hrtime(true);
        try {
            foreach (['Diagnostics A', 'Diagnostics B'] as $name) {
                // Null: checks that run at the same time have all the connections of the test room.
                $joins[] = $relay->join(self::RELAY_ROOM, ['id' => 0, 'name' => $name])
                    ?? throw new RuntimeException(self::t('The test room has too many connections. Try again in a minute.'));
            }
            [$a, $b] = $joins;
            $from = $relay->member(self::RELAY_ROOM, $a['conn'], 0);
            $to = $relay->member(self::RELAY_ROOM, $b['conn'], 0);
            // Null: the cache store did not keep the connection. The message did not get through.
            if ($from !== null && $to !== null) {
                $relay->sync(self::RELAY_ROOM, $a['conn'], $from, $a['cursor'], [['t' => 'diagnostics', 'd' => $token]]);
                $answer = $relay->sync(self::RELAY_ROOM, $b['conn'], $to, $b['cursor'], []);
            }
        } finally {
            foreach ($joins as $join) {
                $relay->leave(self::RELAY_ROOM, $join['conn']);
            }
        }
        $ms = (int) round((hrtime(true) - $start) / 1e6);

        if (! in_array($token, array_column($answer['messages'], 'd'), true)) {
            return CheckResult::fail(self::t('A test message did not get through the relay.'), self::t('Check the cache check: the relay keeps its messages in the cache store.'));
        }
        if ($ms > self::SLOW_RELAY_MS) {
            return CheckResult::warn(self::t('A test message got through the relay in {ms} ms. That is slow: each poll of each page does this work.', ['ms' => $ms]), self::t('Use a faster cache store (redis), or the WebSocket transport.'));
        }

        return CheckResult::pass(self::t('A test message got through the relay in {ms} ms.', ['ms' => $ms]));
    }

    /** The Craft, CKEditor and plugin versions against the tested versions. */
    private function versions(): CheckResult
    {
        $installed = ['craftcms/cms' => Cms::version()];
        if (InstalledVersions::isInstalled('craftcms/ckeditor')) {
            $installed['craftcms/ckeditor'] = (string) InstalledVersions::getPrettyVersion('craftcms/ckeditor');
        }

        $all = [];
        $untested = [];
        foreach ($installed as $package => $version) {
            $all[] = "{$package} {$version}";
            if (! self::satisfies($version, self::TESTED[$package])) {
                $untested[] = self::t('{package} (tested: {tested})', ['package' => "{$package} {$version}", 'tested' => self::TESTED[$package]]);
            }
        }
        $plugin = 'Multiplayer '.Multiplayer::getInstance()->version;

        return $untested === []
            ? CheckResult::pass(self::t('{plugin} with {packages}: tested.', ['plugin' => $plugin, 'packages' => implode(', ', $all)]))
            : CheckResult::warn(
                self::t('{plugin} is not tested with {packages}. It can work.', ['plugin' => $plugin, 'packages' => implode(', ', $untested)]),
                self::t('Update the plugin, or run the e2e suites (tests/README.md) before you use it in production.'),
            );
    }

    private static function satisfies(string $version, string $constraint): bool
    {
        try {
            return Semver::satisfies($version, $constraint);
        } catch (Throwable) {
            return false;
        }
    }

    /** @return array{0: string, 1: ?string, 2: array<string, mixed>} the name, driver and config of the broadcast connection */
    private function connection(): array
    {
        $name = (string) config('broadcasting.default');
        $connection = (array) config("broadcasting.connections.$name", []);

        return [$name, isset($connection['driver']) ? (string) $connection['driver'] : null, $connection];
    }
}
