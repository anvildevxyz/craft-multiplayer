<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Rooms\Rooms;
use Anvildev\Multiplayer\Tests\Content;
use CraftCms\Cms\Http\Middleware\SendBroadcasts;
use CraftCms\Cms\Http\Middleware\StartSessionWithoutPersistence;
use Illuminate\Http\Request;
use Illuminate\Session\Middleware\StartSession;
use Illuminate\View\Middleware\ShareErrorsFromSession;

// The plugin's action routes, called over HTTP: they read the session without saving it, and
// the join checks have a limit.

beforeEach(function () {
    $this->c = Content::make();
    $this->room = Rooms::name('entry', $this->c->entry->id, 1);
    $this->actingAs($this->c->admin);
});

/** The middleware of a site action route of the plugin. */
function sessionRouteMiddleware(string $action): array
{
    return app('router')->getRoutes()->match(Request::create("/actions/multiplayer/$action", 'POST'))->gatherMiddleware();
}

it('gives every co-editor action the middleware of the polled routes', function (string $action) {
    $middleware = sessionRouteMiddleware($action);

    expect($middleware)->toContain(StartSessionWithoutPersistence::class)
        ->and(app('router')->getRoutes()->match(Request::create("/actions/multiplayer/$action", 'POST'))->excludedMiddleware())
        ->toContain(StartSession::class, ShareErrorsFromSession::class, SendBroadcasts::class);
})->with(['auth', 'rooms/keep', 'rooms/exit', 'rooms/stored', 'relay/join', 'relay/sync', 'relay/leave', 'relay/peek', 'cards/adopt', 'cards/rebase']);

it('gives relay/leave the same middleware as rooms/exit, but for the limit', function () {
    $without = fn (string $action) => array_values(array_filter(sessionRouteMiddleware($action), fn (string $m) => ! str_starts_with($m, 'throttle:')));

    expect($without('relay/leave'))->toBe($without('rooms/exit'));
});

it('keeps the page\'s queued notices in the session after relay/leave', function () {
    $queued = ['__broadcasts' => [['message' => 'Entry saved']], '_flash' => ['old' => [], 'new' => ['__broadcasts']]];

    $this->withSession($queued)->postJson('/actions/multiplayer/relay/leave', ['room' => $this->room, 'conn' => 'gone'])->assertOk();

    expect(session('__broadcasts'))->toBe([['message' => 'Entry saved']]);
});

it('refuses relay/leave without a valid CSRF token', function () {
    // Laravel skips the CSRF check while unit tests run.
    app()['env'] = 'local';

    $this->postJson('/actions/multiplayer/relay/leave', ['room' => $this->room, 'conn' => 'gone'])->assertStatus(419);
});

it('limits auth and rooms/keep for each user', function (string $action) {
    expect(sessionRouteMiddleware($action))->toContain('throttle:multiplayer-join');

    for ($n = 0; $n < 60; $n++) {
        expect($this->postJson("/actions/multiplayer/$action", ['room' => $this->room])->getStatusCode())->not->toBe(429);
    }
    $this->postJson("/actions/multiplayer/$action", ['room' => $this->room])->assertStatus(429);
})->with(['auth', 'rooms/keep']);
