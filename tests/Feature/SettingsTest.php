<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Http\ConfigController;
use Anvildev\Multiplayer\Multiplayer;
use Anvildev\Multiplayer\Relay\Relay;
use Anvildev\Multiplayer\Rooms\ActiveRooms;
use Anvildev\Multiplayer\Settings;
use Anvildev\Multiplayer\Tests\Content;
use CraftCms\Cms\Cms;
use CraftCms\Cms\Support\Facades\Elements;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\Log;

// The overrides from config/craft/multiplayer.php pass the rules of the settings page, and the
// relay member TTL follows pollQuiet.

/** The config answer for the signed-in user. */
function configNow(): array
{
    return json_decode(app(ConfigController::class)()->getContent(), true);
}

/** Expects one log warning that names the setting. */
function expectWarningFor(string $name): void
{
    Log::shouldHaveReceived('warning')->withArgs(fn (string $message) => str_contains($message, "\"$name\""))->once();
}

beforeEach(function () {
    // The warnings of each test, in order.
    $this->warnings = $warnings = new ArrayObject;
    Log::spy()->shouldReceive('warning')->andReturnUsing(fn (string $message) => $warnings->append($message));
    // One process runs all tests: each test starts with no warning that the process knows of.
    Settings::forgetWarnings();
});

/** The number of log warnings that name the setting. */
function warningsFor(object $test, string $name): int
{
    return count(array_filter($test->warnings->getArrayCopy(), fn (string $message) => str_contains($message, "\"$name\"")));
}

it('uses the default cache store for an unknown cacheStore, and a save works', function () {
    $c = Content::make();
    $settings = settingsWith(['cacheStore' => 'nope']);

    expect($settings->cacheStore)->toBeNull()
        ->and(Multiplayer::cache()->getStore())->toBe(Cache::store()->getStore());
    expectWarningFor('cacheStore');

    // A save reads the plugin's cache store (ActiveRooms).
    app(ActiveRooms::class)->mark($c->entry->id);
    $c->entry->title = 'Saved with a bad cacheStore';
    expect(Elements::saveElement($c->entry))->toBeTrue();
});

it('resets an unknown transport, and allows no room for a transport that is not known', function () {
    expect(settingsWith(['transport' => 'websocket'])->transport)->toBe('auto');
    expectWarningFor('transport');

    // A model that did not pass sanitize(), for example a value set at runtime.
    $settings = new Settings;
    $settings->transport = 'websocket';
    expect($settings->allowsRoomKind('draft'))->toBeFalse()
        ->and($settings->hasTransport())->toBeFalse();
});

it('sends the default poll interval for pollActive "abc"', function () {
    $c = Content::make();
    settingsWith(['transport' => 'http', 'pollActive' => 'abc']);
    auth(Cms::config()->security->getAuthGuard())->setUser($c->admin);

    $answer = json_decode(app(ConfigController::class)()->getContent(), true);
    expect($answer['http'])->toBe(['active' => 300, 'quiet' => 1500]);
    expectWarningFor('pollActive');
});

it('keeps valid overrides as they are, without a warning', function () {
    $settings = settingsWith([
        'transport' => 'http',
        'pollActive' => 500,
        'pollQuiet' => 30000,
        'clientEventRate' => 5,
        'cacheStore' => 'array',
        'clientHost' => 'ws.example.test',
        'clientPort' => 6001,
        'clientScheme' => 'https',
        'writeLock' => '$MULTIPLAYER_WRITE_LOCK',
        'idleTimeout' => 0,
    ]);

    expect($settings->sanitize())->toBe([])
        ->and($settings->transport)->toBe('http')
        ->and($settings->pollActive)->toBe(500)
        ->and($settings->pollQuiet)->toBe(30000)
        ->and($settings->clientEventRate)->toBe(5)
        ->and($settings->cacheStore)->toBe('array')
        ->and($settings->clientHost)->toBe('ws.example.test')
        ->and($settings->clientPort)->toBe(6001)
        ->and($settings->clientScheme)->toBe('https')
        ->and($settings->writeLock)->toBe('$MULTIPLAYER_WRITE_LOCK')
        ->and($settings->idleTimeout)->toBe(0);
    Log::shouldNotHaveReceived('warning');
});

it('sends the idle timeout in every config answer: 30 minutes by default, the default for a bad value', function () {
    $c = Content::make();
    auth(Cms::config()->security->getAuthGuard())->setUser($c->admin);

    settingsWith(['transport' => 'http']);
    expect(configNow()['idleTimeout'])->toBe(30);

    settingsWith(['transport' => 'off', 'idleTimeout' => 5]);
    expect(configNow())->toMatchArray(['enabled' => false, 'idleTimeout' => 5]);

    settingsWith(['transport' => 'http', 'idleTimeout' => -1]);
    expect(configNow()['idleTimeout'])->toBe(30);
    expectWarningFor('idleTimeout');
});

it('refuses a pollActive that is more than pollQuiet', function () {
    $settings = new Settings;
    $settings->pollActive = 2000;
    $settings->pollQuiet = 1000;
    expect($settings->validate())->toBeFalse()
        ->and($settings->errors()->has('pollActive'))->toBeTrue();

    expect($settings->sanitize())->toBe(['pollActive'])
        ->and([$settings->pollActive, $settings->pollQuiet])->toBe([300, 1000]);
    expectWarningFor('pollActive');
});

it('resets pollQuiet too when it is less than the default pollActive', function () {
    $settings = new Settings;
    $settings->pollActive = 500;
    $settings->pollQuiet = 200;

    expect($settings->sanitize())->toBe(['pollActive', 'pollQuiet'])
        ->and([$settings->pollActive, $settings->pollQuiet])->toBe([300, 1500]);
});

// sanitize() runs in each request: a setting that is not valid must not fill the log.

it('logs one warning for a setting and value that is not valid, and one more for another value', function () {
    settingsWith(['cacheStore' => 'nope']);
    settingsWith(['cacheStore' => 'nope']);
    tap(new Settings, fn (Settings $settings) => $settings->cacheStore = 'nope')->sanitize();
    expect(warningsFor($this, 'cacheStore'))->toBe(1);

    // Another value of the same setting, and another setting with a value that is not valid.
    settingsWith(['cacheStore' => 'nope2', 'idleTimeout' => -1]);
    settingsWith(['cacheStore' => 'nope2', 'idleTimeout' => -1]);
    expect(warningsFor($this, 'cacheStore'))->toBe(2)
        ->and(warningsFor($this, 'idleTimeout'))->toBe(1)
        // Each time, the plugin uses the default value.
        ->and(Multiplayer::settings()->cacheStore)->toBeNull()
        ->and(Multiplayer::settings()->resetSettings())->toHaveKeys(['cacheStore', 'idleTimeout']);
});

it('logs the warning again after one hour', function () {
    settingsWith(['idleTimeout' => -1]);
    $this->travel(Settings::WARN_PERIOD - 60)->seconds();
    settingsWith(['idleTimeout' => -1]);
    expect(warningsFor($this, 'idleTimeout'))->toBe(1);

    $this->travel(120)->seconds();
    settingsWith(['idleTimeout' => -1]);
    expect(warningsFor($this, 'idleTimeout'))->toBe(2);
});

it('logs one warning on all servers: the default cache store keeps it, not the store of the cacheStore setting', function () {
    settingsWith(['cacheStore' => 'nope']);
    expect(warningsFor($this, 'cacheStore'))->toBe(1);

    // Another process (a PHP-FPM request, another server) knows of no warning: the cache does.
    Settings::forgetWarnings();
    settingsWith(['cacheStore' => 'nope']);
    expect(warningsFor($this, 'cacheStore'))->toBe(1);
});

it('asks the cache one time in the period for a warning that the process knows of (an Octane worker)', function () {
    $adds = 0;
    Illuminate\Support\Facades\Event::listen(Illuminate\Cache\Events\KeyWritten::class, function ($event) use (&$adds) {
        $adds += str_starts_with($event->key, 'multiplayer:invalid-setting:') ? 1 : 0;
    });
    settingsWith(['idleTimeout' => -1]);
    settingsWith(['idleTimeout' => -1]);
    settingsWith(['idleTimeout' => -1]);

    expect($adds)->toBe(1);
});

it('logs the warning, one time for the process, when the cache fails: a request never fails for it', function () {
    // The default store has a driver that does not exist: Cache::store() throws.
    config(['cache.default' => 'broken', 'cache.stores.broken' => ['driver' => 'none']]);
    $settings = new Settings;
    $settings->idleTimeout = -1;
    expect($settings->sanitize())->toBe(['idleTimeout'])
        ->and($settings->idleTimeout)->toBe(30);
    $settings->idleTimeout = -1;
    $settings->sanitize();

    expect(warningsFor($this, 'idleTimeout'))->toBe(1);
});

it('keeps the member TTL at 20 s with the default settings', function () {
    expect(Relay::memberTtl(new Settings))->toBe(20);
});

it('keeps a relay member that polls every 60 s with pollQuiet 30000', function () {
    $settings = new Settings;
    $settings->pollQuiet = 30000;
    $room = 'multiplayer.draft.999.1';
    $relay = new Relay(Cache::store('array'), Relay::memberTtl($settings));

    $a = $relay->join($room, ['id' => 1, 'name' => 'A']);
    $member = $relay->member($room, $a['conn'], 1);
    for ($poll = 0; $poll < 3; $poll++) {
        // A hidden tab: 2 × pollQuiet between two polls. The member is still there just before the poll.
        $this->travel(60)->seconds();
        expect(array_column($relay->members($room), 'id'))->toBe([1]);
        $relay->sync($room, $a['conn'], $member, $a['cursor'], []);
    }

    // The default TTL of 20 s: the member is gone before its next poll.
    $short = new Relay(Cache::store('array'));
    $short->join('multiplayer.draft.998.1', ['id' => 2, 'name' => 'B']);
    $this->travel(60)->seconds();
    expect($short->members('multiplayer.draft.998.1'))->toBe([]);
});

it('builds the settings page with the idle timeout, the caret default and the author colors', function () {
    $nodes = serialize(Multiplayer::getInstance()->settingsUi()?->nodes() ?? []);

    expect($nodes)->toContain('idleTimeout')->toContain('showCarets')->toContain('authorColors');
});

it('sends the caret default and the author colors setting in every config answer: on by default', function (string $setting) {
    $c = Content::make();
    auth(Cms::config()->security->getAuthGuard())->setUser($c->admin);

    settingsWith(['transport' => 'http']);
    expect(configNow()[$setting])->toBeTrue();

    settingsWith(['transport' => 'off', $setting => false]);
    expect(configNow())->toMatchArray(['enabled' => false, $setting => false]);
})->with(['showCarets', 'authorColors']);

it('sends the soft lock settings in every config answer: off by default, 60 s idle time', function () {
    $c = Content::make();
    auth(Cms::config()->security->getAuthGuard())->setUser($c->admin);

    settingsWith(['transport' => 'http']);
    expect(configNow())->toMatchArray(['softLocks' => false, 'softLockIdle' => 60]);

    settingsWith(['transport' => 'off', 'softLocks' => true, 'softLockIdle' => 0]);
    expect(configNow())->toMatchArray(['enabled' => false, 'softLocks' => true, 'softLockIdle' => 0]);

    settingsWith(['transport' => 'http', 'softLocks' => true, 'softLockIdle' => Settings::SOFT_LOCK_IDLE_MAX + 1]);
    expect(configNow())->toMatchArray(['softLocks' => true, 'softLockIdle' => 60]);
    expectWarningFor('softLockIdle');
});

it('builds the settings page with the soft lock settings', function () {
    $nodes = serialize(Multiplayer::getInstance()->settingsUi()?->nodes() ?? []);

    expect($nodes)->toContain('softLocks')->toContain('softLockIdle');
});

it('sends the claim settings in every config answer: off by default, 30 minutes', function () {
    $c = Content::make();
    auth(Cms::config()->security->getAuthGuard())->setUser($c->admin);

    settingsWith(['transport' => 'http']);
    expect(configNow())->toMatchArray(['claims' => false, 'claimMaxTime' => 1800]);

    settingsWith(['transport' => 'off', 'claims' => true, 'claimMaxTime' => 600]);
    expect(configNow())->toMatchArray(['enabled' => false, 'claims' => true, 'claimMaxTime' => 600]);

    settingsWith(['transport' => 'http', 'claims' => true, 'claimMaxTime' => 10]);
    expect(configNow())->toMatchArray(['claims' => true, 'claimMaxTime' => 1800]);
    expectWarningFor('claimMaxTime');
});

it('builds the settings page with the claim settings', function () {
    $nodes = serialize(Multiplayer::getInstance()->settingsUi()?->nodes() ?? []);

    expect($nodes)->toContain('claims')->toContain('claimMaxTime');
});

it('sends the anchored comments setting in every config answer: off by default', function () {
    $c = Content::make();
    auth(Cms::config()->security->getAuthGuard())->setUser($c->admin);

    settingsWith(['transport' => 'http']);
    expect(configNow()['anchoredComments'])->toBeFalse();

    settingsWith(['transport' => 'off', 'anchoredComments' => true]);
    expect(configNow())->toMatchArray(['enabled' => false, 'anchoredComments' => true]);
    expect(serialize(Multiplayer::getInstance()->settingsUi()?->nodes() ?? []))->toContain('anchoredComments');
});

it('builds the results box of "Test connection" as a live region', function () {
    expect(serialize(Multiplayer::getInstance()->settingsUi()?->nodes() ?? []))->toContain('data-multiplayer-results role="status"');
});
