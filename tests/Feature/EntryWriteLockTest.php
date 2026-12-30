<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Http\Middleware\EntryWriteLock;
use Anvildev\Multiplayer\Multiplayer;
use Anvildev\Multiplayer\Rooms\ActiveRooms;
use Anvildev\Multiplayer\Rooms\Rooms;
use Anvildev\Multiplayer\Tests\Content;
use CraftCms\Cms\Cms;
use Illuminate\Http\Request;
use Illuminate\Routing\Route;
use Illuminate\Support\Facades\DB;

// When the entry write lock runs (EntryWriteLock, ActiveRooms).

beforeEach(function () {
    $this->c = Content::make();
    Multiplayer::cache()->flush();
    auth(Cms::config()->security->getAuthGuard())->setUser($this->c->admin);
});

/** A request to a write action, with the route that Craft matches for it. */
function writeRequest(string $action, array $input, string $method = 'POST', ?string $uri = null): Request
{
    $request = Request::create("/admin/actions/$action", $method, $input);
    $route = new Route($method, $uri ?? "{cpTrigger}/{actionTrigger}/$action", fn () => null);
    $request->setRouteResolver(fn () => $route);

    return $request;
}

/**
 * Runs the middleware with an action that tries to take the lock of $root.
 *
 * @return array{ran: bool, locked: bool} locked: the lock of $root was held while the action ran
 */
function runAction(Request $request, int $root): array
{
    $result = ['ran' => false, 'locked' => false];
    (new EntryWriteLock)->handle($request, function () use (&$result, $root) {
        $lock = Multiplayer::cache()->getStore()->lock("multiplayer:write:$root", 1);
        $result = ['ran' => true, 'locked' => ! $lock->get()];
        $result['locked'] || $lock->release();

        return response('ok');
    });

    return $result;
}

it('runs an action with no query and no lock when no root has a room', function () {
    DB::flushQueryLog();
    DB::enableQueryLog();
    $result = runAction(writeRequest('elements/save-draft', ['elementId' => $this->c->entry->id]), $this->c->entry->id);
    $queries = DB::getQueryLog();
    DB::disableQueryLog();

    expect($result)->toBe(['ran' => true, 'locked' => false])
        ->and($queries)->toBe([]);
});

it('marks the entry when a member joins its live entry room', function () {
    expect(app(ActiveRooms::class)->has($this->c->entry->id))->toBeFalse()
        ->and((new Rooms)->join($this->c->admin, Rooms::ENTRY, $this->c->entry->id, 1))->toBeArray()
        ->and(app(ActiveRooms::class)->has($this->c->entry->id))->toBeTrue()
        ->and(app(ActiveRooms::class)->any())->toBeTrue();
});

it('does not lock an action when only another root has a room', function () {
    app(ActiveRooms::class)->mark(999_999_999);

    expect(runAction(writeRequest('elements/save-draft', ['elementId' => $this->c->entry->id]), $this->c->entry->id))
        ->toBe(['ran' => true, 'locked' => false]);
});

it('holds the lock of an active root while the action runs, and releases it after', function (string $action) {
    app(ActiveRooms::class)->mark($this->c->entry->id);

    expect(runAction(writeRequest($action, ['elementId' => $this->c->entry->id]), $this->c->entry->id))
        ->toBe(['ran' => true, 'locked' => true])
        ->and(Multiplayer::cache()->getStore()->lock("multiplayer:write:{$this->c->entry->id}", 1)->get())->toBeTrue();
})->with(EntryWriteLock::ACTIONS);

it('locks the root entry for a draft, a card and a card of a draft', function (string $param, Closure $id) {
    app(ActiveRooms::class)->mark($this->c->entry->id);

    expect(runAction(writeRequest('elements/save', [$param => $id($this->c)]), $this->c->entry->id))
        ->toBe(['ran' => true, 'locked' => true]);
})->with([
    'the shared draft' => ['elementId', fn (Content $c) => $c->draft->id],
    'a card' => ['elementId', fn (Content $c) => $c->cardIds[0]],
    'a card of the shared draft' => ['elementId', fn (Content $c) => $c->draftCardId],
    'the owner of a new card' => ['ownerId', fn (Content $c) => $c->draft->id],
    'a canonical ID' => ['canonicalId', fn (Content $c) => $c->entry->id],
]);

it('locks the root of the first element of a bulk action, and of the owner of a new Matrix entry', function (string $action, Closure $input) {
    app(ActiveRooms::class)->mark($this->c->entry->id);

    expect(runAction(writeRequest($action, $input($this->c)), $this->c->entry->id))->toBe(['ran' => true, 'locked' => true]);
})->with([
    'delete-elements/delete' => ['delete-elements/delete', fn (Content $c) => ['elementIds' => [$c->cardIds[0], $c->cardIds[1] ?? $c->cardIds[0]]]],
    'elements/bulk-duplicate' => ['elements/bulk-duplicate', fn (Content $c) => ['elements' => [['id' => $c->cardIds[0]]], 'newAttributes' => []]],
    'matrix/create-entry' => ['matrix/create-entry', fn (Content $c) => ['ownerId' => $c->draft->id, 'fieldId' => $c->cards->id]],
    'elements/revert' => ['elements/revert', fn (Content $c) => ['elementId' => $c->entry->id, 'revisionId' => 1]],
]);

it('has only Craft actions that Craft has as POST routes', function (string $action) {
    $routes = collect(app('router')->getRoutes()->getRoutes())
        ->filter(fn (Route $route) => in_array('POST', $route->methods(), true) && str_ends_with($route->uri(), "{actionTrigger}/$action"));

    expect($routes)->not->toBeEmpty();
})->with(EntryWriteLock::ACTIONS);

it('does not lock', function (Closure $request, ?Closure $before = null) {
    app(ActiveRooms::class)->mark($this->c->entry->id);
    $before && $before($this);

    expect(runAction($request($this->c), $this->c->entry->id))->toBe(['ran' => true, 'locked' => false]);
})->with([
    'with the write lock off' => [
        fn (Content $c) => writeRequest('elements/save-draft', ['elementId' => $c->entry->id]),
        fn () => Multiplayer::settings()->writeLock = false,
    ],
    'for a guest' => [
        fn (Content $c) => writeRequest('elements/save-draft', ['elementId' => $c->entry->id]),
        fn () => auth(Cms::config()->security->getAuthGuard())->forgetUser(),
    ],
    'a GET request' => [fn (Content $c) => writeRequest('elements/save-draft', ['elementId' => $c->entry->id], 'GET')],
    'an action that is not in the list' => [fn (Content $c) => writeRequest('elements/get-element-editor', ['elementId' => $c->entry->id])],
    'a route that is not an action route' => [fn (Content $c) => writeRequest('elements/save', ['elementId' => $c->entry->id], uri: '{cpTrigger}/content/elements/save')],
    'a request with no element' => [fn () => writeRequest('elements/save', [])],
]);
