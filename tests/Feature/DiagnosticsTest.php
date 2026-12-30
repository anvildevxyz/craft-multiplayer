<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Activity\SessionEnded;
use Anvildev\Multiplayer\Diagnostics\CheckResult;
use Anvildev\Multiplayer\Diagnostics\Diagnostics;
use Anvildev\Multiplayer\Http\DiagnosticsController;
use Anvildev\Multiplayer\Multiplayer;
use Anvildev\Multiplayer\Tests\Content;
use CraftCms\Cms\Cms;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\Log;
use Symfony\Component\HttpKernel\Exception\HttpException;

use function CraftCms\Cms\t;

// The server checks of the setup (src/Diagnostics/Diagnostics.php), with fake broadcast
// connections and cache stores.

beforeEach(function () {
    Multiplayer::settings()->transport = 'auto';
    // A store with locks that all servers share. The tests' default store is `array`.
    config(['cache.stores.database.connection' => null, 'cache.stores.database.lock_connection' => null]);
    Multiplayer::settings()->cacheStore = 'database';
});

/** @return CheckResult the result of one check */
function diagnosticsCheck(string $name): CheckResult
{
    return app(Diagnostics::class)->run($name)[0];
}

$pusher = ['driver' => 'pusher', 'key' => 'k', 'secret' => 's', 'app_id' => '1', 'options' => ['cluster' => 'eu', 'host' => 'api-eu.pusher.com', 'port' => 443, 'scheme' => 'https']];
$reverb = ['driver' => 'reverb', 'key' => 'rk', 'secret' => 's', 'app_id' => '1', 'options' => ['host' => 'reverb.example.test', 'port' => 8080, 'scheme' => 'https']];
$soketi = ['driver' => 'pusher', 'key' => 'k', 'secret' => 's', 'app_id' => '1', 'options' => ['host' => 'soketi.example.test', 'port' => 6001, 'scheme' => 'https']];
$ably = ['driver' => 'ably', 'key' => 'public:secret'];

it('passes each check with a WebSocket server that is set up', function (array $connection, string $where) {
    useBroadcaster($connection);
    $results = app(Diagnostics::class)->run();
    $by = array_column($results, null, 'name');

    expect(array_keys($by))->toBe(Diagnostics::CHECKS)
        ->and(Diagnostics::failed($results))->toBeFalse()
        ->and(array_unique(array_column(array_slice($results, 0, 6), 'status')))->toBe([CheckResult::PASS])
        ->and($by['broadcaster']->message)->toContain($where);
})->with([
    'Pusher' => [$pusher, 'cluster eu'],
    'Reverb' => [$reverb, 'wss://reverb.example.test:8080'],
    'Soketi' => [$soketi, 'wss://soketi.example.test:6001'],
    'Ably' => [$ably, 'wss://realtime-pusher.ably.io:443'],
]);

it('warns with the settings that went back to their default value, and the rule of each', function () {
    Log::spy();
    settingsWith(['pollActive' => 'abc', 'cacheStore' => 'nope', 'transport' => 'http']);
    $result = diagnosticsCheck('settings');

    expect($result->status)->toBe(CheckResult::WARN)
        ->and($result->message)->toContain('pollActive:')->toContain('cacheStore:')->not->toContain('transport:')
        ->and($result->fix)->toContain('config/craft/multiplayer.php');

    settingsWith(['transport' => 'http']);
    expect(diagnosticsCheck('settings')->status)->toBe(CheckResult::PASS);
});

it('fails the broadcaster check when a key is missing', function (array $connection, string $missing, string $variables) {
    useBroadcaster($connection);
    $result = diagnosticsCheck('broadcaster');

    expect($result->status)->toBe(CheckResult::FAIL)
        ->and($result->message)->toContain($missing)
        ->and($result->fix)->toContain($variables);
})->with([
    'Reverb without a secret' => [['secret' => ''] + $reverb, 'secret', 'REVERB_APP_SECRET'],
    'Pusher without an app ID' => [['app_id' => null] + $pusher, 'app_id', 'PUSHER_APP_ID'],
    'Ably with an empty secret' => [['key' => 'public:'] + $ably, 'key', 'ABLY_KEY'],
]);

it('fails the broadcaster check for `echo` without a key, and skips it for `auto`: the pages use the relay', function (array $connection, string $variables) {
    useBroadcaster($connection);
    Multiplayer::settings()->transport = 'echo';
    $echo = diagnosticsCheck('broadcaster');
    Multiplayer::settings()->transport = 'auto';

    expect($echo->status)->toBe(CheckResult::FAIL)
        ->and($echo->message)->toContain('key')
        ->and($echo->fix)->toContain($variables)
        ->and(diagnosticsCheck('broadcaster')->status)->toBe(CheckResult::SKIP)
        ->and(diagnosticsCheck('transport')->status)->toBe(CheckResult::PASS)
        ->and(diagnosticsCheck('transport')->message)->toContain('HTTP relay');
})->with([
    'Reverb without a key' => [['key' => ''] + $reverb, 'REVERB_APP_KEY'],
    'Ably without the secret part' => [['key' => 'public'] + $ably, 'ABLY_KEY'],
    'Ably with an empty public part' => [['key' => ':secret'] + $ably, 'ABLY_KEY'],
]);

it('fails the broadcaster check when the browsers have no host', function () use ($reverb) {
    useBroadcaster(['options' => ['port' => 8080]] + $reverb);
    $result = diagnosticsCheck('broadcaster');

    expect($result->status)->toBe(CheckResult::FAIL)
        ->and($result->message)->toContain('no host')
        ->and($result->fix)->toContain('REVERB_HOST')
        ->and($result->fix)->toContain('clientHost');
});

it('warns about a Reverb rate limit under 10 messages a second, and passes without one', function () use ($reverb) {
    useBroadcaster($reverb);
    config(['reverb.apps.apps' => [['key' => 'rk', 'rate_limiting' => ['enabled' => true, 'max_attempts' => 300, 'decay_seconds' => 60]]]]);
    $limited = diagnosticsCheck('rateLimit');
    config(['reverb.apps.apps' => [['key' => 'rk', 'rate_limiting' => ['enabled' => true, 'max_attempts' => 60, 'decay_seconds' => 1]]]]);
    $high = diagnosticsCheck('rateLimit');
    config(['reverb.apps.apps' => [['key' => 'rk', 'rate_limiting' => ['enabled' => false]]]]);

    expect($limited->status)->toBe(CheckResult::WARN)
        ->and($limited->message)->toContain('5 messages a second')
        ->and($limited->fix)->toContain('max_attempts')
        ->and($high->status)->toBe(CheckResult::PASS)
        ->and(diagnosticsCheck('rateLimit')->message)->toContain('no rate limit');
});

it('checks the transport against a broadcaster without the Pusher protocol', function () {
    useBroadcaster(null);

    Multiplayer::settings()->transport = 'echo';
    $echo = diagnosticsCheck('transport');
    Multiplayer::settings()->transport = 'auto';
    $auto = diagnosticsCheck('transport');
    Multiplayer::settings()->transport = 'off';
    $off = diagnosticsCheck('transport');

    expect($echo->status)->toBe(CheckResult::FAIL)
        ->and($echo->message)->toContain('log')
        ->and($echo->fix)->toContain('BROADCAST_CONNECTION')
        ->and($auto->status)->toBe(CheckResult::PASS)
        ->and($auto->message)->toContain('HTTP relay')
        ->and($off->status)->toBe(CheckResult::WARN)
        ->and(diagnosticsCheck('broadcaster')->status)->toBe(CheckResult::SKIP)
        ->and(diagnosticsCheck('rateLimit')->status)->toBe(CheckResult::SKIP)
        ->and(diagnosticsCheck('relay')->status)->toBe(CheckResult::SKIP);
});

it('fails a transport value that the plugin does not know', function () use ($reverb) {
    useBroadcaster($reverb);
    Multiplayer::settings()->transport = 'websocket';
    $result = diagnosticsCheck('transport');

    expect($result->status)->toBe(CheckResult::FAIL)
        ->and($result->message)->toContain('“websocket”')
        ->and($result->fix)->toContain('auto, echo, http, off');
});

it('runs a relay round trip with its time, and the relay keeps no item of the test room', function () use ($reverb) {
    useBroadcaster($reverb);
    Multiplayer::settings()->transport = 'http';
    Multiplayer::settings()->cacheStore = 'diagnostics_array';
    config(['cache.stores.diagnostics_array' => ['driver' => 'array', 'serialize' => true]]);

    $result = diagnosticsCheck('relay');
    // The array store has items only in this test: the test room and its members are gone.
    $left = array_filter(array_keys((fn () => $this->storage)->call(Cache::store('diagnostics_array')->getStore())), fn (string $key) => str_contains($key, 'diagnostics'));

    expect($result->status)->toBe(CheckResult::PASS)
        ->and($result->message)->toMatch('/in \d+ ms/')
        ->and(array_filter($left, fn (string $key) => ! str_ends_with($key, ':seq')))->toBe([]);
});

it('warns about a file store and fails an array store and a store without locks', function () {
    config(['cache.stores.diagnostics_file' => ['driver' => 'file', 'path' => storage_path('framework/cache/diagnostics')]]);
    Multiplayer::settings()->cacheStore = 'diagnostics_file';
    $file = diagnosticsCheck('cache');

    config(['cache.stores.diagnostics_array' => ['driver' => 'array']]);
    Multiplayer::settings()->cacheStore = 'diagnostics_array';
    $array = diagnosticsCheck('cache');

    Cache::extend('nolocks', fn () => Cache::repository(storeWithoutLocks()));
    config(['cache.stores.diagnostics_nolocks' => ['driver' => 'nolocks']]);
    Multiplayer::settings()->cacheStore = 'diagnostics_nolocks';
    $nolocks = diagnosticsCheck('cache');

    expect($file->status)->toBe(CheckResult::WARN)
        ->and($file->fix)->toContain('more than one server')
        ->and($array->status)->toBe(CheckResult::FAIL)
        ->and($nolocks->status)->toBe(CheckResult::FAIL)
        ->and($nolocks->message)->toContain('no locks');
});

it('checks the versions against the tested versions', function () {
    $result = diagnosticsCheck('versions');

    expect($result->status)->toBe(CheckResult::PASS)
        ->and($result->message)->toContain('craftcms/cms '.Cms::version());
});

it('refuses an unknown check', function () {
    app(Diagnostics::class)->run('nothing');
})->throws(InvalidArgumentException::class);

it('ends the console command with exit code 1 when a check fails, and 0 else', function () use ($reverb) {
    useBroadcaster($reverb);
    $this->artisan('multiplayer:check')->expectsOutputToContain('PASS  transport')->assertExitCode(0);

    useBroadcaster(null);
    Multiplayer::settings()->transport = 'echo';
    $this->artisan('multiplayer:check')->expectsOutputToContain('FAIL  transport')->expectsOutputToContain('Fix: Set BROADCAST_CONNECTION')->assertExitCode(1);
    $this->artisan('multiplayer:check', ['check' => 'cache'])->assertExitCode(0);
    $this->artisan('multiplayer:check', ['check' => 'nothing'])->assertExitCode(2);
});

it('gives the results to admins only', function () use ($reverb) {
    useBroadcaster($reverb);
    $guard = auth(Cms::config()->security->getAuthGuard());
    $c = Content::make();
    $guard->setUser($c->admin);
    $answer = app(DiagnosticsController::class)(app(Diagnostics::class))->getData(true);

    $guard->setUser($c->editor);
    $status = 200;
    try {
        app(DiagnosticsController::class)(app(Diagnostics::class));
    } catch (HttpException $e) {
        $status = $e->getStatusCode();
    }

    expect($answer['failed'])->toBeFalse()
        ->and(array_column($answer['results'], 'name'))->toBe(Diagnostics::CHECKS)
        ->and($status)->toBe(403);
});

it('gives the results, the fix label of the command and the activity labels in the language of the request', function () use ($reverb) {
    useBroadcaster($reverb);
    Multiplayer::settings()->transport = 'http';
    app()->setLocale('de');

    $relay = diagnosticsCheck('relay');
    useBroadcaster(null);
    Multiplayer::settings()->transport = 'echo';
    $transport = diagnosticsCheck('transport');

    // The time is a plain number, not a number in the German form.
    expect($relay->message)->toMatch('/^Eine Testnachricht kam in \d+ ms durch das Relay\.$/')
        ->and($transport->message)->toContain('Die Einstellung «Übertragung» ist «echo»')->toContain('«log» (log)')
        ->and($transport->fix)->toStartWith('Setzen Sie BROADCAST_CONNECTION')
        ->and(t(SessionEnded::label(), category: 'multiplayer'))->toBe('Live-Sitzung beendet');
    $this->artisan('multiplayer:check', ['check' => 'transport'])->expectsOutputToContain('FAIL  transport')->expectsOutputToContain('Lösung: Setzen Sie BROADCAST_CONNECTION')->assertExitCode(1);
});
