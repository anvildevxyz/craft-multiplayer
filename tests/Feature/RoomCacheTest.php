<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Multiplayer;
use Anvildev\Multiplayer\Rooms\AccessWatcher;
use Anvildev\Multiplayer\Rooms\ActiveRooms;
use Anvildev\Multiplayer\Rooms\Memberships;
use Anvildev\Multiplayer\Rooms\RevokedUsers;
use Anvildev\Multiplayer\Rooms\Rooms;
use Anvildev\Multiplayer\Tests\Content;
use Illuminate\Cache\ArrayStore;
use Illuminate\Cache\Events\KeyWritten;
use Illuminate\Cache\Repository as CacheRepository;
use Illuminate\Cache\Events\RetrievingKey;
use Illuminate\Cache\Events\RetrievingManyKeys;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\Event;

// How often a join writes to the plugin's cache store.

beforeEach(function () {
    $this->c = Content::make();
    $this->rooms = new Rooms;
    Multiplayer::cache()->flush();
});

/** The keys that the callback writes to the cache. */
function cacheWrites(callable $fn): array
{
    $written = [];
    Event::listen(KeyWritten::class, function (KeyWritten $event) use (&$written): void {
        $written[] = $event->key;
    });
    $fn();

    return $written;
}

it('writes only the time of the join when the same user joins the same room again soon', function () {
    $id = $this->c->entry->id;

    expect(count(cacheWrites(fn () => $this->rooms->join($this->c->admin, 'entry', $id, 1))))->toBeGreaterThan(1)
        // The Live sessions utility shows the time of the newest join (RecentJoins).
        ->and(cacheWrites(fn () => $this->rooms->join($this->c->admin, 'entry', $id, 1)))->toBe(["multiplayer:room-joins:multiplayer.entry.$id.1"]);
});

it('writes the marks again when they are older than REFRESH_AFTER', function () {
    $id = $this->c->entry->id;
    $old = time() - ActiveRooms::REFRESH_AFTER - 1;
    Multiplayer::cache()->putMany(["multiplayer:active:$id" => $old, 'multiplayer:active:any' => $old], ActiveRooms::TTL);

    app(ActiveRooms::class)->mark($id);

    expect(Multiplayer::cache()->get("multiplayer:active:$id"))->toBeGreaterThan($old)
        ->and(Multiplayer::cache()->get('multiplayer:active:any'))->toBeGreaterThan($old)
        ->and(app(ActiveRooms::class)->has($id))->toBeTrue();
});

it('marks a root again whose mark is not a time', function () {
    Multiplayer::cache()->put('multiplayer:active:5', true, ActiveRooms::TTL);

    expect(cacheWrites(fn () => app(ActiveRooms::class)->mark(5)))->toContain('multiplayer:active:5');
});

it('reads the rooms of many users with one cache read, and leaves out users without rooms', function () {
    $memberships = app(Memberships::class);
    $memberships->record(1, 'multiplayer.entry.5.1');
    $memberships->record(3, 'multiplayer.draft.4.1');

    $reads = ['one' => 0, 'many' => 0];
    Event::listen(RetrievingKey::class, function () use (&$reads): void {
        $reads['one']++;
    });
    Event::listen(RetrievingManyKeys::class, function () use (&$reads): void {
        $reads['many']++;
    });

    expect($memberships->roomsOfMany([1, 2, 3]))->toBe([1 => ['multiplayer.entry.5.1'], 3 => ['multiplayer.draft.4.1']])
        ->and($reads)->toBe(['one' => 0, 'many' => 1]);
});

it('keeps the room caches in the plugin\'s cache store, not in the app\'s default store', function () {
    config(['cache.stores.multiplayer_other' => ['driver' => 'array', 'serialize' => false]]);
    Multiplayer::settings()->cacheStore = 'multiplayer_other';
    $plugin = Cache::store('multiplayer_other');
    $default = Cache::store();
    expect($plugin)->not->toBe($default);

    $this->c->setEditorCoEdit(true);
    $id = $this->c->entry->id;
    $room = Rooms::name('entry', $id, 1);
    $written = cacheWrites(fn () => $this->rooms->join($this->c->editor, 'entry', $id, 1));
    $this->c->setEditorCoEdit(false);
    app(AccessWatcher::class)->check($this->c->editor->id);

    expect($written)->toContain("multiplayer:active:$id", "multiplayer:member-rooms:{$this->c->editor->id}")
        ->and($plugin->get("multiplayer:active:$id"))->toBeInt()
        ->and($plugin->get("multiplayer:revoked:$room"))->toHaveKey($this->c->editor->id)
        ->and($default->get("multiplayer:active:$id"))->toBeNull()
        ->and($default->get('multiplayer:active:any'))->toBeNull()
        ->and($default->get("multiplayer:revoked:$room"))->toBeNull()
        ->and($default->get("multiplayer:member-rooms:{$this->c->editor->id}"))->toBeNull()
        // The write lock, the relay and the keep read the same store.
        ->and(app(ActiveRooms::class)->has($id))->toBeTrue()
        ->and(app(RevokedUsers::class)->of($room))->toBe([$this->c->editor->id])
        ->and((new RevokedUsers(Multiplayer::cache()))->of($room))->toBe(app(RevokedUsers::class)->of($room))
        ->and(app(Memberships::class)->roomsOf($this->c->editor->id))->toBe([]);
});

/** A cache store that counts its reads and the locks it gives out. */
function countingStore(): ArrayStore
{
    return new class extends ArrayStore
    {
        /** @var list<string> */
        public array $lockNames = [];

        public int $reads = 0;

        public function get($key)
        {
            $this->reads++;

            return parent::get($key);
        }

        public function lock($name, $seconds = 0, $owner = null)
        {
            $this->lockNames[] = $name;

            return parent::lock($name, $seconds, $owner);
        }
    };
}

it('writes the room lists under a lock on their key', function () {
    $store = countingStore();
    $cache = new CacheRepository($store);
    $revoked = new RevokedUsers($cache);
    $memberships = new Memberships($cache);
    $room = 'multiplayer.entry.5.1';

    $revoked->add($room, 7);
    $revoked->readmit($room, 8);
    $revoked->readmit($room, 7);
    expect($store->lockNames)->toBe(["multiplayer:revoked:$room:lock", "multiplayer:revoked:$room:lock"])
        ->and($revoked->of($room))->toBe([]);

    $store->lockNames = [];
    $memberships->record(7, $room);
    $memberships->record(7, 'multiplayer.entry.6.1');
    $memberships->forget(7, 'multiplayer.entry.9.1');
    $memberships->forget(7, 'multiplayer.entry.6.1');
    expect($store->lockNames)->toBe(array_fill(0, 3, 'multiplayer:member-rooms:7:lock'))
        ->and($memberships->roomsOf(7))->toBe([$room]);

    // A room that the list got less than REFRESH_AFTER ago: one read, no lock, no write.
    $store->lockNames = [];
    $store->reads = 0;
    expect(cacheWrites(fn () => $memberships->record(7, $room)))->toBe([])
        ->and($store->lockNames)->toBe([])
        ->and($store->reads)->toBe(1);
});

it('writes the room lists without a lock when the store has no locks', function () {
    $cache = new CacheRepository(storeWithoutLocks());

    (new RevokedUsers($cache))->add('multiplayer.entry.5.1', 7);
    (new Memberships($cache))->record(7, 'multiplayer.entry.5.1');

    expect((new RevokedUsers($cache))->of('multiplayer.entry.5.1'))->toBe([7])
        ->and((new Memberships($cache))->roomsOf(7))->toBe(['multiplayer.entry.5.1']);
});
