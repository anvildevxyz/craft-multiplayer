<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Relay\Relay;
use Illuminate\Cache\ArrayStore;
use Illuminate\Cache\Lock;
use Illuminate\Cache\Repository;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\DB;

// How the relay reads the cache: a constant number of reads for one sync, and a short wait for
// a room lock that another write holds.

/** The database cache store on the test connection. */
function relayDatabaseStore(): Repository
{
    config(['cache.stores.database.connection' => null, 'cache.stores.database.lock_connection' => null]);

    return Cache::store('database');
}

/**
 * The database queries of one sync of the first member, in a room with $count members that each sent
 * one message.
 */
function queriesOfOneSync(int $count): int
{
    $relay = new Relay(relayDatabaseStore());
    $room = "multiplayer.draft.$count.1";
    $joined = [];
    for ($i = 1; $i <= $count; $i++) {
        $joined[$i] = $relay->join($room, ['id' => $i, 'name' => "U$i"]);
    }
    $first = $relay->member($room, $joined[1]['conn'], 1);
    for ($i = 2; $i <= $count; $i++) {
        $relay->sync($room, $joined[$i]['conn'], $relay->member($room, $joined[$i]['conn'], $i), $joined[$i]['cursor'], [['t' => 'upd', 'd' => "from $i"]]);
    }

    $queries = 0;
    DB::listen(function () use (&$queries): void {
        $queries++;
    });
    $answer = $relay->sync($room, $joined[1]['conn'], $first, $joined[1]['cursor'], []);
    $counted = $queries;

    expect($answer['messages'])->toHaveCount($count - 1)
        ->and($answer['members'])->toHaveCount($count);

    return $counted;
}

it('reads the cache the same number of times for 2 and for 10 members', function () {
    expect(queriesOfOneSync(10))->toBe(queriesOfOneSync(2));
});

it('gives a long backlog in order, over more than one cache read', function () {
    $relay = new Relay(Cache::store('array'));
    $room = 'multiplayer.draft.994.1';
    $a = $relay->join($room, ['id' => 1, 'name' => 'A']);
    $b = $relay->join($room, ['id' => 2, 'name' => 'B']);
    $mb = $relay->member($room, $b['conn'], 2);
    for ($i = 1; $i <= 150; $i++) {
        $relay->sync($room, $b['conn'], $mb, 0, [['t' => 'upd', 'd' => "m$i"]]);
    }

    $answer = $relay->sync($room, $a['conn'], $relay->member($room, $a['conn'], 1), $a['cursor'], []);
    expect(array_column($answer['messages'], 'd'))->toBe(array_map(fn (int $i) => "m$i", range(1, 150)))
        ->and($answer['cursor'])->toBe($a['cursor'] + 150);
});

it('stops a poll answer after about MAX_RESPONSE_BYTES, with the cursor there', function () {
    $relay = new Relay(Cache::store('array'));
    $room = 'multiplayer.draft.993.1';
    $a = $relay->join($room, ['id' => 1, 'name' => 'A']);
    $b = $relay->join($room, ['id' => 2, 'name' => 'B']);
    $mb = $relay->member($room, $b['conn'], 2);
    for ($i = 1; $i <= 3; $i++) {
        $relay->sync($room, $b['conn'], $mb, 0, [['t' => 'upd', 'd' => str_repeat((string) $i, 600_000)]]);
    }
    $ma = $relay->member($room, $a['conn'], 1);

    $first = $relay->sync($room, $a['conn'], $ma, $a['cursor'], []);
    $rest = $relay->sync($room, $a['conn'], $ma, $first['cursor'], []);
    expect($first['messages'])->toHaveCount(2)
        ->and($first['cursor'])->toBe($a['cursor'] + 2)
        ->and($rest['messages'])->toHaveCount(1)
        ->and($rest['cursor'])->toBe($a['cursor'] + 3);
});

/** An array store whose room locks are busy at the first try, and that records the wait between tries. */
class BusyLockStore extends ArrayStore
{
    /** @var list<int> */
    public array $sleeps = [];

    public function lock($name, $seconds = 0, $owner = null)
    {
        return new class($this, $name, $seconds, $owner) extends Lock
        {
            private int $tries = 0;

            public function __construct(private BusyLockStore $store, $name, $seconds, $owner)
            {
                parent::__construct($name, $seconds, $owner);
            }

            public function acquire()
            {
                $this->store->sleeps[] = $this->sleepMilliseconds;

                return ++$this->tries > 1;
            }

            public function release()
            {
                return true;
            }

            public function forceRelease() {}

            protected function getCurrentOwner()
            {
                return $this->owner;
            }
        };
    }
}

it('tries a busy room lock again after a short wait', function () {
    $store = new BusyLockStore;
    $relay = new Relay(new Repository($store));
    $room = 'multiplayer.draft.992.1';
    $a = $relay->join($room, ['id' => 1, 'name' => 'A']);
    $ma = $relay->member($room, $a['conn'], 1);

    $start = hrtime(true);
    $relay->sync($room, $a['conn'], $ma, $a['cursor'], [['t' => 'upd', 'd' => 'x']]);
    $ms = (hrtime(true) - $start) / 1e6;

    expect(max($store->sleeps))->toBeLessThanOrEqual(50)
        ->and($ms)->toBeLessThan(150);
});

it('reads the index of the room one time less when sync() gets the index that member() read', function () {
    $relay = new Relay(relayDatabaseStore());
    $room = 'multiplayer.draft.991.1';
    $a = $relay->join($room, ['id' => 1, 'name' => 'A']);
    $relay->join($room, ['id' => 2, 'name' => 'B']);
    $member = $relay->member($room, $a['conn'], 1, $index);

    $queries = 0;
    DB::listen(function () use (&$queries): void {
        $queries++;
    });
    $without = $relay->sync($room, $a['conn'], $member, $a['cursor'], [], revoked: []);
    $read = $queries;
    $with = $relay->sync($room, $a['conn'], $member, $a['cursor'], [], revoked: [], index: $index);

    expect($queries - $read)->toBe($read - 1)
        ->and($with['members'])->toBe($without['members'])
        ->and($with['members'])->toHaveCount(2);
});
