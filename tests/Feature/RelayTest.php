<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Relay\Relay;
use Anvildev\Multiplayer\Rooms\RevokedUsers;
use Anvildev\Multiplayer\Rooms\Rooms;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

// The HTTP relay store, with the array cache.

beforeEach(function () {
    $this->relay = new Relay(Cache::store('array'));
    $this->room = 'multiplayer.draft.999.1';
});

it('lists one member for each user, also with two connections', function () {
    $this->relay->join($this->room, ['id' => 1, 'name' => 'A']);
    $b = $this->relay->join($this->room, ['id' => 2, 'name' => 'B']);
    expect($b['members'])->toHaveCount(2);

    $this->relay->join($this->room, ['id' => 1, 'name' => 'A']);
    expect($this->relay->members($this->room))->toHaveCount(2);
});

it('accepts a connection only for its own user', function () {
    $a = $this->relay->join($this->room, ['id' => 1, 'name' => 'A']);

    expect($this->relay->member($this->room, $a['conn'], 1))->not->toBeNull()
        ->and($this->relay->member($this->room, $a['conn'], 2))->toBeNull();
});

it('passes messages to the others in order, not to the sender', function () {
    $a = $this->relay->join($this->room, ['id' => 1, 'name' => 'A']);
    $b = $this->relay->join($this->room, ['id' => 2, 'name' => 'B']);
    $ma = $this->relay->member($this->room, $a['conn'], 1);
    $mb = $this->relay->member($this->room, $b['conn'], 2);

    $own = $this->relay->sync($this->room, $a['conn'], $ma, $a['cursor'], [['t' => 'upd', 'd' => 'x1'], ['t' => 'aw']]);
    expect($own['messages'])->toBe([]);

    $r = $this->relay->sync($this->room, $b['conn'], $mb, $b['cursor'], []);
    expect($r['messages'])->toHaveCount(2)
        ->and($r['messages'][0]['d'])->toBe('x1');

    $again = $this->relay->sync($this->room, $b['conn'], $mb, $r['cursor'], []);
    expect($again['messages'])->toBe([])
        ->and($again)->not->toHaveKey('reset');
});

it('gives a reset for a cursor ahead of the room and for an expired batch', function () {
    $a = $this->relay->join($this->room, ['id' => 1, 'name' => 'A']);
    $b = $this->relay->join($this->room, ['id' => 2, 'name' => 'B']);
    $ma = $this->relay->member($this->room, $a['conn'], 1);
    $mb = $this->relay->member($this->room, $b['conn'], 2);
    $this->relay->sync($this->room, $a['conn'], $ma, $a['cursor'], [['t' => 'upd', 'd' => 'x1']]);
    $r = $this->relay->sync($this->room, $b['conn'], $mb, $b['cursor'], []);

    expect($this->relay->sync($this->room, $b['conn'], $mb, $r['cursor'] + 50, []))->toHaveKey('reset');

    Cache::store('array')->forget("multiplayer:relay:{$this->room}:batch:1");
    expect($this->relay->sync($this->room, $b['conn'], $mb, 0, []))->toHaveKey('reset');
});

it('removes a user when all their connections leave', function () {
    $a = $this->relay->join($this->room, ['id' => 1, 'name' => 'A']);
    $a2 = $this->relay->join($this->room, ['id' => 1, 'name' => 'A']);
    $this->relay->join($this->room, ['id' => 2, 'name' => 'B']);

    $this->relay->leave($this->room, $a['conn']);
    $this->relay->leave($this->room, $a2['conn']);

    expect(array_column($this->relay->members($this->room), 'name'))->toBe(['B']);
});

// Ring buffer and garbage collection.

it('gives a reset, never a newer batch, for a slot that a newer batch uses', function () {
    $c = $this->relay->join($this->room, ['id' => 1, 'name' => 'A']);
    $d = $this->relay->join($this->room, ['id' => 2, 'name' => 'B']);
    $mc = $this->relay->member($this->room, $c['conn'], 1);
    $md = $this->relay->member($this->room, $d['conn'], 2);
    $this->relay->sync($this->room, $c['conn'], $mc, $c['cursor'], [['t' => 'upd', 'd' => 'first']]);
    Cache::store('array')->put("multiplayer:relay:{$this->room}:batch:1", ['seq' => 1 + Relay::SLOTS, 'from' => $c['conn'], 'messages' => [['t' => 'upd', 'd' => 'newer']]], 60);

    $r = $this->relay->sync($this->room, $d['conn'], $md, 0, []);

    expect($r)->toHaveKey('reset')
        ->and($r['messages'])->toBe([])
        ->and(Relay::SLOTS)->toBeGreaterThan(Relay::MAX_BACKLOG);
});

/**
 * The database cache store (Laravel's default), on the default connection. Craft's install makes the
 * `cache` and `cache_locks` tables (LaravelMigrations::ensureCacheTables()), so the test makes no table.
 */
function databaseCache(): Illuminate\Contracts\Cache\Repository
{
    config(['cache.stores.database.connection' => null, 'cache.stores.database.lock_connection' => null]);

    return Cache::store('database');
}

it('keeps at most SLOTS batch rows of a room, and a member that polls gets every message', function () {
    $db = databaseCache();
    $table = config('cache.stores.database.table', 'cache');
    $relay = new Relay($db);
    $room = 'multiplayer.draft.997.1';
    $e = $relay->join($room, ['id' => 1, 'name' => 'A']);
    $f = $relay->join($room, ['id' => 2, 'name' => 'B']);
    $me = $relay->member($room, $e['conn'], 1);
    $mf = $relay->member($room, $f['conn'], 2);
    $cursor = $f['cursor'];
    $got = 0;
    for ($i = 1; $i <= Relay::SLOTS + 200; $i++) {
        $relay->sync($room, $e['conn'], $me, 0, [['t' => 'upd', 'd' => "m$i"]]);
        if ($i % 50 === 0) {
            $r = $relay->sync($room, $f['conn'], $mf, $cursor, []);
            $got += count($r['messages']);
            $cursor = $r['cursor'];
        }
    }
    $got += count($relay->sync($room, $f['conn'], $mf, $cursor, [])['messages']);
    $prefix = $db->getStore()->getPrefix()."multiplayer:relay:$room:batch:";
    $rows = DB::table($table)->where('key', 'like', str_replace(['\\', '%', '_'], ['\\\\', '\\%', '\\_'], $prefix).'%')->count();

    expect($rows)->toBeLessThanOrEqual(Relay::SLOTS)
        ->and($got)->toBe(Relay::SLOTS + 200);
});

it('prunes the plugin\'s expired rows of a database store, and nothing else', function () {
    $db = databaseCache();
    $table = config('cache.stores.database.table', 'cache');
    $prefix = $db->getStore()->getPrefix();
    $expired = $prefix.'multiplayer:relay:multiplayer.draft.996.1:batch:7';
    $alive = $prefix.'multiplayer:relay:multiplayer.draft.996.1:seq';
    $other = $prefix.'not-multiplayer:test';
    DB::table($table)->insert([
        ['key' => $expired, 'value' => serialize('x'), 'expiration' => time() - 10],
        ['key' => $alive, 'value' => serialize(1), 'expiration' => time() + 600],
        ['key' => $other, 'value' => serialize('y'), 'expiration' => time() - 10],
    ]);

    $deleted = (new Anvildev\Multiplayer\Relay\CacheGarbage)->prune('database');
    $left = DB::table($table)->whereIn('key', [$expired, $alive, $other])->pluck('key')->all();

    expect($deleted)->toBeGreaterThanOrEqual(1)
        ->and($left)->not->toContain($expired)
        ->and($left)->toContain($alive)
        ->and($left)->toContain($other)
        ->and((new Anvildev\Multiplayer\Relay\CacheGarbage)->prune('array'))->toBeNull();
});

it('prunes on SQLite too, where a backslash is no LIKE escape, and treats _ in the prefix as a character', function () {
    // SQLite has no default LIKE escape character. Laravel's default cache prefix has underscores.
    config([
        'database.connections.gc_sqlite' => ['driver' => 'sqlite', 'database' => ':memory:', 'prefix' => ''],
        'cache.stores.gc_sqlite' => ['driver' => 'database', 'connection' => 'gc_sqlite', 'table' => 'cache', 'prefix' => 'laravel_cache_'],
    ]);
    Schema::connection('gc_sqlite')->create('cache', function ($table) {
        $table->string('key')->primary();
        $table->mediumText('value');
        $table->integer('expiration');
    });
    $expired = 'laravel_cache_multiplayer:relay:multiplayer.draft.996.1:batch:7';
    // Matches "laravel_cache_multiplayer:%" only when "_" is a wildcard.
    $lookalike = 'laravelXcacheXmultiplayer:relay:other';
    DB::connection('gc_sqlite')->table('cache')->insert([
        ['key' => $expired, 'value' => serialize('x'), 'expiration' => time() - 10],
        ['key' => $lookalike, 'value' => serialize('y'), 'expiration' => time() - 10],
    ]);

    $deleted = (new Anvildev\Multiplayer\Relay\CacheGarbage)->prune('gc_sqlite');
    $left = DB::connection('gc_sqlite')->table('cache')->pluck('key')->all();

    expect($deleted)->toBe(1)
        ->and($left)->toBe([$lookalike]);
});

// An empty room forgets its batches and `index`: on the file store, an expired item goes away only
// when its key is read again. `seq` stays, so that the numbers go on.

/** The room's keys that the relay keeps for the room, not for one connection. */
function roomKeys(string $room): array
{
    $keys = ["multiplayer:relay:$room:seq", "multiplayer:relay:$room:index", "multiplayer:relay:$room:bytes"];
    for ($slot = 0; $slot < Relay::SLOTS; $slot++) {
        $keys[] = "multiplayer:relay:$room:batch:$slot";
    }

    return array_values(array_filter($keys, fn (string $key) => Cache::store('array')->has($key)));
}

/** Sends one message for each member, so that the room has batches. */
function chat(Relay $relay, string $room, array $joins): void
{
    foreach ($joins as $user => $join) {
        $member = $relay->member($room, $join['conn'], $user);
        $relay->sync($room, $join['conn'], $member, $join['cursor'], [['t' => 'upd', 'd' => "from $user"]]);
    }
}

it('forgets the batches and the index when the last member leaves, and keeps seq', function () {
    $joins = [1 => $this->relay->join($this->room, ['id' => 1, 'name' => 'A']), 2 => $this->relay->join($this->room, ['id' => 2, 'name' => 'B'])];
    chat($this->relay, $this->room, $joins);
    $before = roomKeys($this->room);
    expect($before)->toContain("multiplayer:relay:{$this->room}:batch:1")->toContain("multiplayer:relay:{$this->room}:bytes");

    // A leave while another member is still in the room forgets nothing.
    $this->relay->leave($this->room, $joins[1]['conn']);
    expect(roomKeys($this->room))->toBe($before);

    $this->relay->leave($this->room, $joins[2]['conn']);
    expect(roomKeys($this->room))->toBe(["multiplayer:relay:{$this->room}:seq"]);
});

it('forgets the room at the last leave also when the other members timed out without a leave', function () {
    $joins = [1 => $this->relay->join($this->room, ['id' => 1, 'name' => 'A'])];
    $this->travel(Relay::MEMBER_TTL - 5)->seconds();
    $joins[2] = $this->relay->join($this->room, ['id' => 2, 'name' => 'B']);
    chat($this->relay, $this->room, [2 => $joins[2]]);

    // A's record expires; B keeps polling, then leaves.
    $this->travel(6)->seconds();
    $this->relay->leave($this->room, $joins[2]['conn']);

    expect(roomKeys($this->room))->toBe(["multiplayer:relay:{$this->room}:seq"]);
});

it('forgets nothing at a leave when the index is missing', function () {
    $joins = [1 => $this->relay->join($this->room, ['id' => 1, 'name' => 'A']), 2 => $this->relay->join($this->room, ['id' => 2, 'name' => 'B'])];
    chat($this->relay, $this->room, $joins);
    Cache::store('array')->forget("multiplayer:relay:{$this->room}:index");

    $this->relay->leave($this->room, $joins[1]['conn']);

    expect(roomKeys($this->room))->toContain("multiplayer:relay:{$this->room}:batch:1");
});

it('forgets the room of members that all timed out at the next join, and the new member gets a working room', function () {
    $joins = [1 => $this->relay->join($this->room, ['id' => 1, 'name' => 'A']), 2 => $this->relay->join($this->room, ['id' => 2, 'name' => 'B'])];
    chat($this->relay, $this->room, $joins);
    chat($this->relay, $this->room, $joins);

    $this->travel(Relay::MEMBER_TTL + 1)->seconds();
    $c = $this->relay->join($this->room, ['id' => 3, 'name' => 'C']);
    expect($c['cursor'])->toBe(4)
        ->and($c['members'])->toHaveCount(1)
        ->and(roomKeys($this->room))->toBe(["multiplayer:relay:{$this->room}:seq", "multiplayer:relay:{$this->room}:index"]);

    $d = $this->relay->join($this->room, ['id' => 4, 'name' => 'D']);
    chat($this->relay, $this->room, [3 => $c]);
    $answer = $this->relay->sync($this->room, $d['conn'], $this->relay->member($this->room, $d['conn'], 4), $d['cursor'], []);
    expect(array_column($answer['messages'], 'd'))->toBe(['from 3'])
        ->and($answer)->not->toHaveKey('reset');
});

it('gives a full sync to a connection with an old cursor after a cleanup, never only the new batches', function () {
    $a = $this->relay->join($this->room, ['id' => 1, 'name' => 'A']);
    chat($this->relay, $this->room, [1 => $a]);
    chat($this->relay, $this->room, [1 => $a]);
    $this->relay->leave($this->room, $a['conn']);

    // New batches after the cleanup: 3 and 4.
    $b = $this->relay->join($this->room, ['id' => 2, 'name' => 'B']);
    chat($this->relay, $this->room, [2 => $b]);
    chat($this->relay, $this->room, [2 => $b]);

    // A mirror that the index lost polls with its old cursor 1 (batch 2 is gone), or one ahead of the room.
    $m = $this->relay->join($this->room, ['id' => 3, 'name' => 'M'], mirror: true);
    $record = $this->relay->member($this->room, $m['conn'], 3);
    expect($this->relay->sync($this->room, $m['conn'], $record, 1, []))->toHaveKey('reset')
        ->and($this->relay->sync($this->room, $m['conn'], $record, 9, []))->toHaveKey('reset');
});

it('names the other relay pages in the join answer: connections, not users, with the age of the newest request', function () {
    $a = $this->relay->join($this->room, ['id' => 1, 'name' => 'A']);
    expect($a['others'])->toBe(['count' => 0, 'age' => null]);

    // A second tab of the same user: the member list has one user, `others` has the first tab.
    $a2 = $this->relay->join($this->room, ['id' => 1, 'name' => 'A']);
    expect($a2['members'])->toHaveCount(1)
        ->and($a2['others'])->toBe(['count' => 1, 'age' => 0]);

    // The first tab polled 9 s ago, the second one 4 s ago: the age is the one of the newest request.
    $cache = Cache::store('array');
    foreach ([[$a, 9], [$a2, 4]] as [$join, $ago]) {
        $key = "multiplayer:relay:{$this->room}:member:{$join['conn']}";
        $cache->put($key, ['seen' => time() - $ago] + $cache->get($key), Relay::MEMBER_TTL);
    }
    $b = $this->relay->join($this->room, ['id' => 2, 'name' => 'B']);
    expect($b['others'])->toBe(['count' => 2, 'age' => 4])
        ->and($this->relay->others($this->room)['count'])->toBe(3);
});

it('does not name the pages that cannot answer a new member: a mirror, a watcher, a revoked user, a connection that timed out', function () {
    $this->relay->join($this->room, ['id' => 1, 'name' => 'Gone']);
    $this->travel(Relay::MEMBER_TTL + 1)->seconds();
    $this->relay->join($this->room, ['id' => 2, 'name' => 'M'], mirror: true);
    $this->relay->join($this->room, ['id' => 3, 'name' => 'W', 'role' => Rooms::WATCH]);
    $this->relay->join($this->room, ['id' => 4, 'name' => 'R']);
    (new RevokedUsers(Cache::store('array')))->add($this->room, 4);

    expect($this->relay->join($this->room, ['id' => 5, 'name' => 'E'])['others'])->toBe(['count' => 0, 'age' => null]);
    // A watcher who joins gets the editor.
    expect($this->relay->join($this->room, ['id' => 3, 'name' => 'W', 'role' => Rooms::WATCH])['others']['count'])->toBe(1);
});
