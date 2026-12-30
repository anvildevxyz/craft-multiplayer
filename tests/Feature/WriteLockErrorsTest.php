<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Http\Middleware\EntryWriteLock;
use Anvildev\Multiplayer\Multiplayer;
use Anvildev\Multiplayer\Rooms\ActiveRooms;
use CraftCms\Cms\Cms;
use CraftCms\Cms\User\Elements\User;
use Illuminate\Cache\ArrayStore;
use Illuminate\Cache\Lock;
use Illuminate\Contracts\Debug\ExceptionHandler;
use Illuminate\Http\Request;
use Illuminate\Http\Response;
use Illuminate\Routing\Route;
use Illuminate\Support\Facades\Cache;

// The write lock never makes a write action fail: a cache store error is reported, and the action runs
// one time.

/** An array store whose locks fail at $fails: 'acquire' or 'release'. */
class FailingLockStore extends ArrayStore
{
    public function __construct(public string $fails)
    {
        parent::__construct();
    }

    public function lock($name, $seconds = 0, $owner = null)
    {
        return new class($name, $seconds, $owner, $this->fails) extends Lock
        {
            public function __construct($name, $seconds, $owner, private string $fails)
            {
                parent::__construct($name, $seconds, $owner);
            }

            public function acquire()
            {
                return $this->fails === 'acquire' ? throw new RuntimeException('acquire failed') : true;
            }

            public function release()
            {
                return $this->fails === 'release' ? throw new RuntimeException('release failed') : true;
            }

            public function forceRelease() {}

            protected function getCurrentOwner()
            {
                return $this->owner;
            }
        };
    }
}

/** An array store that fails at every read. */
class FailingReadStore extends ArrayStore
{
    public function get($key)
    {
        throw new RuntimeException('read failed');
    }

    public function many(array $keys)
    {
        throw new RuntimeException('read failed');
    }
}

const WRITE_ROOT = 987_654;

beforeEach(function () {
    auth(Cms::config()->security->getAuthGuard())->setUser(User::find()->admin()->one());

    $this->reported = [];
    $handler = Mockery::mock(ExceptionHandler::class)->shouldIgnoreMissing();
    $handler->shouldReceive('report')->andReturnUsing(function (Throwable $e) {
        $this->reported[] = $e->getMessage();
    });
    app()->instance(ExceptionHandler::class, $handler);
});

/** Uses a store as the plugin's cache store, and marks WRITE_ROOT as active in it. */
function useStore(ArrayStore $store): void
{
    Cache::extend('write-lock-test', fn () => Cache::repository($store));
    config(['cache.stores.write-lock-test' => ['driver' => 'write-lock-test']]);
    Cache::forgetDriver('write-lock-test');
    Multiplayer::settings()->cacheStore = 'write-lock-test';
    app(ActiveRooms::class)->mark(WRITE_ROOT);
}

/** A save-draft request for WRITE_ROOT (an element ID without a row is its own root), with its route. */
function writeLockRequest(): Request
{
    $request = Request::create('/admin/actions/elements/save-draft', 'POST', ['elementId' => WRITE_ROOT]);
    $route = new Route('POST', '{cpTrigger}/{actionTrigger}/elements/save-draft', fn () => null);
    $request->setRouteResolver(fn () => $route);

    return $request;
}

/**
 * Runs the middleware for the request, with an action that counts its runs.
 *
 * @return array{runs: int, body: string}
 */
function saveThroughLock(): array
{
    $runs = 0;
    $response = (new EntryWriteLock)->handle(writeLockRequest(), function () use (&$runs) {
        $runs++;

        return new Response('saved');
    });

    return ['runs' => $runs, 'body' => $response->getContent()];
}

it('runs the action one time when the lock cannot be acquired', function () {
    useStore(new FailingLockStore('acquire'));

    expect(saveThroughLock())->toBe(['runs' => 1, 'body' => 'saved'])
        ->and($this->reported)->toBe(['acquire failed']);
});

it('runs the action one time, not two times, when the lock cannot be released', function () {
    useStore(new FailingLockStore('release'));

    expect(saveThroughLock())->toBe(['runs' => 1, 'body' => 'saved'])
        ->and($this->reported)->toBe(['release failed']);
});

it('runs the action when the ActiveRooms store fails', function () {
    app()->instance(ActiveRooms::class, new ActiveRooms(Cache::repository(new FailingReadStore)));

    expect(saveThroughLock())->toBe(['runs' => 1, 'body' => 'saved'])
        ->and($this->reported)->toBe(['read failed']);
});

it('still holds the lock with a store that works', function () {
    useStore(new ArrayStore);
    $store = Multiplayer::cache()->getStore();

    $held = null;
    (new EntryWriteLock)->handle(writeLockRequest(), function () use ($store, &$held) {
        $held = ! $store->lock('multiplayer:write:'.WRITE_ROOT, 1)->get();

        return new Response('saved');
    });

    expect($held)->toBeTrue()
        ->and($this->reported)->toBe([]);
});

it('lets an exception of the action itself through, after one run', function () {
    useStore(new ArrayStore);
    $runs = 0;

    expect(function () use (&$runs) {
        (new EntryWriteLock)->handle(writeLockRequest(), function () use (&$runs) {
            $runs++;
            throw new LogicException('the action failed');
        });
    })->toThrow(LogicException::class, 'the action failed')
        ->and($runs)->toBe(1);
});
