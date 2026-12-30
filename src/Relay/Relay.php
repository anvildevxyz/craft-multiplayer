<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Relay;

use Anvildev\Multiplayer\Rooms\RevokedUsers;
use Anvildev\Multiplayer\Rooms\Rooms;
use Anvildev\Multiplayer\Settings;
use Illuminate\Contracts\Cache\LockProvider;
use Illuminate\Contracts\Cache\Repository;
use Illuminate\Support\Carbon;
use RuntimeException;

/**
 * The HTTP relay: the channel of the rooms for hosts without a WebSocket service.
 *
 * The browsers poll. Each request sends the member's new messages and gets the messages of the
 * others since its cursor. The relay keeps everything in Laravel's cache:
 *
 *   {room}:seq          the number of the last batch
 *   {room}:batch:{slot} one batch: its number, the connection that sent it and its messages (short
 *                       TTL). The slot is the number modulo SLOTS: a ring buffer, so that a room has
 *                       at most SLOTS batch keys. The database and file stores delete an expired item
 *                       only when it is read again, and nothing reads an old batch again.
 *   {room}:member:{c}   a connection: its user, its presence data, the time of the last join check
 *                       and of the last request, and its requests in this minute and the last one
 *   {room}:index        the connections of the room
 *   {room}:bytes        the bytes of the members' batches of the last BATCH_TTL seconds (see hasSpace())
 *
 * Like the WebSocket path, the relay never reads the messages. The join check is the only gate.
 */
final class Relay
{
    /** A batch lives this long. A member that is away longer gets a reset and syncs again. */
    public const int BATCH_TTL = 120;

    /** The sender of server batches. Connection IDs are hex, so no member can have this ID. */
    public const string SERVER = 'server';

    /** Message types that only the server sends. The same list as SERVER_TYPES in resources/js/transport.js (RelayServerTest checks it). */
    public const array SERVER_TYPES = ['saved', 'applied', 'revoked', 'discarded', 'outside', 'ended', 'removed', 'claim-ended', 'comments'];

    /** The message types that carry document updates: a watcher may not send them. */
    public const array DOCUMENT_TYPES = ['upd', 'sync'];

    /**
     * A connection that does not poll for this long has left: the shortest member TTL. With a long
     * pollQuiet, the TTL is longer (memberTtl()).
     */
    public const int MEMBER_TTL = 20;

    /** Seconds on top of the longest wait between two polls: for the request time of a slow poll. */
    public const int MEMBER_MARGIN = 10;

    /** The join check runs again after this time, so a revoked permission takes effect. */
    public const int RECHECK_AFTER = 300;

    /** A member that is more batches behind gets a reset. */
    public const int MAX_BACKLOG = 400;

    /** The batch slots of a room. More than MAX_BACKLOG, so a member never reads a reused slot. */
    public const int SLOTS = 512;

    /** About the most bytes of messages in one poll response. The member gets the rest next time. */
    public const int MAX_RESPONSE_BYTES = 1_000_000;

    /**
     * The most connections of one user in one room: each join and each poll reads all the records of the
     * room. An honest user has one connection for each tab that shows the room's element.
     */
    public const int MAX_CONNECTIONS = 10;

    /**
     * The most bytes of members' messages that one room keeps (the batches of the last BATCH_TTL seconds).
     * Without it, the batch slots can hold SLOTS requests of the largest size, about 256 MB for each room.
     * An honest room is far below it: a full sync of a large document has a few megabytes.
     */
    public const int MAX_ROOM_BYTES = 64_000_000;

    /** Seconds of one entry of the room's byte count. */
    private const int BYTES_STEP = 10;

    /** The most batches that a poll reads with one cache call. */
    private const int BATCH_READ = 64;

    /** Milliseconds between two tries for a room's lock that another write holds. */
    private const int LOCK_RETRY_MS = 10;

    private readonly RevokedUsers $revoked;

    /**
     * @param  int  $memberTtl  seconds: see memberTtl()
     * @param  RevokedUsers|null  $revoked  null: the revoked lists in the same cache
     * @param  int  $maxRoomBytes  see MAX_ROOM_BYTES
     */
    public function __construct(
        private readonly Repository $cache,
        private readonly int $memberTtl = self::MEMBER_TTL,
        ?RevokedUsers $revoked = null,
        private readonly int $maxRoomBytes = self::MAX_ROOM_BYTES,
    ) {
        $this->revoked = $revoked ?? new RevokedUsers($cache);
    }

    /**
     * The HTTP status that refuses a member's message, or null when the member may send it: 422 for a
     * message that is not one or has a server's type, 403 for a document update of a watcher.
     */
    public static function refusal(string $role, mixed $message): ?int
    {
        if (! is_array($message) || in_array($message['t'] ?? null, self::SERVER_TYPES, true)) {
            return 422;
        }

        return $role === Rooms::WATCH && in_array($message['t'] ?? null, self::DOCUMENT_TYPES, true) ? 403 : null;
    }

    /**
     * The member TTL for the settings: more than the longest wait between two polls of a page (a hidden
     * tab waits 2 × pollQuiet) plus MEMBER_MARGIN, and at least MEMBER_TTL. So a member never times out
     * between two of its own polls.
     */
    public static function memberTtl(Settings $settings): int
    {
        return max(self::MEMBER_TTL, (int) ceil(2 * $settings->pollQuiet / 1000) + self::MEMBER_MARGIN);
    }

    /**
     * Adds a connection to a room. Null when the user has MAX_CONNECTIONS connections in the room.
     *
     * $mirror: the connection of a page that is on the WebSocket and only copies its messages into the
     * relay for the members who fell back to it (the mirror, see CONTEXT.md). It counts as a member, but
     * not as a page that fell back.
     *
     * `others` in the answer: the pages that were on the relay before this join (see others()). The
     * member list has users: it does not tell a page that its own user has another tab in the room.
     *
     * @param  array{id: int, name: string}  $member
     * @return array{conn: string, cursor: int, members: list<array<string, mixed>>, others: array{count: int, age: int|null}}|null
     */
    public function join(string $room, array $member, bool $mirror = false): ?array
    {
        $conn = bin2hex(random_bytes(12));
        $revoked = $this->revoked->of($room);
        $others = $this->locked($room, function () use ($room, $conn, $member, $mirror, $revoked): ?array {
            // Keep the connections that are still there: one read for all of them.
            $known = (array) $this->cache->get($this->key($room, 'index'), []);
            $records = array_filter($this->memberRecords($room, $known), is_array(...));
            // All members timed out: the room's batches are of no use to anyone.
            if ($known !== [] && $records === []) {
                $this->forgetRoom($room);
            }
            if (count(array_filter($records, fn (array $record) => $record['user'] === $member['id'])) >= self::MAX_CONNECTIONS) {
                return null;
            }
            $this->cache->put($this->key($room, "member:$conn"), [
                'user' => $member['id'],
                'info' => $member,
                'checked' => time(),
                'seen' => time(),
                'mirror' => $mirror,
            ], $this->memberTtl);
            $this->cache->put($this->key($room, 'index'), [...array_keys($records), $conn], 86400);

            return self::summary($records, $revoked);
        });
        if ($others === null) {
            return null;
        }

        return [
            'conn' => $conn,
            'cursor' => (int) $this->cache->get($this->key($room, 'seq'), 0),
            'members' => $this->members($room, $revoked),
            'others' => $others,
        ];
    }

    /**
     * The pages on the relay that can answer a new member: how many (`count`), and the seconds since
     * the newest request of one of them (`age`, null for none). It counts connections, not users, so a
     * second tab of a user counts. A mirror does not count (its page answers on the WebSocket), nor does a
     * watcher or a revoked user (they do not answer). A new page waits for the answer of a page that
     * polls slowly (a hidden tab) before it fills the room: `age` tells it if such a page still polls.
     *
     * @return array{count: int, age: int|null}
     */
    public function others(string $room): array
    {
        return self::summary($this->connections($room), $this->revoked->of($room));
    }

    /**
     * @param  array<string, array<string, mixed>>  $records  connection → record
     * @param  list<int>  $revoked
     * @return array{count: int, age: int|null}
     */
    private static function summary(array $records, array $revoked): array
    {
        $seen = [];
        foreach ($records as $record) {
            if (! ($record['mirror'] ?? false) && ($record['info']['role'] ?? null) !== Rooms::WATCH && ! in_array($record['user'], $revoked, true)) {
                $seen[] = (int) ($record['seen'] ?? 0);
            }
        }

        return ['count' => count($seen), 'age' => $seen === [] ? null : max(0, time() - max($seen))];
    }

    /**
     * The record of a user's connection, or null when the connection is gone or belongs to another user.
     * The room's index must have the connection: a poll that runs at the same time as the leave can
     * write the record again, and that record must not count.
     *
     * $index gets the room's index as this call read it: sync() takes it, so that one request reads
     * the index one time.
     *
     * @param  array<mixed>|null  $index
     * @return array{user: int, info: array<string, mixed>, checked: int, seen: int, mirror: bool, minute?: int, hits?: int, lastHits?: int}|null
     */
    public function member(string $room, string $conn, int $userId, ?array &$index = null): ?array
    {
        $record = $this->key($room, "member:$conn");
        $key = $this->key($room, 'index');
        $found = $this->cache->many([$record, $key]);
        $member = $found[$record];
        $index = (array) $found[$key];

        return is_array($member) && $member['user'] === $userId && in_array($conn, $index, true) ? $member : null;
    }

    /** True when the join check must run again for a connection. */
    public function needsCheck(array $member): bool
    {
        return time() - $member['checked'] >= self::RECHECK_AFTER;
    }

    /**
     * Sends a member's messages and returns the others' messages since its cursor.
     *
     * $revoked: the room's revoked users, when the caller read them already (RevokedUsers::of()).
     * $index: the room's index, when the caller read it already (member()).
     *
     * @param  array<string, mixed>  $member  the connection's record, from member()
     * @param  list<array<string, mixed>>  $messages
     * @param  list<int>|null  $revoked
     * @param  array<mixed>|null  $index
     * @return array{cursor: int, messages: list<mixed>, server: list<mixed>, members: list<array<string, mixed>>, reset?: true}
     */
    public function sync(string $room, string $conn, array $member, int $cursor, array $messages, bool $checked = false, ?array $revoked = null, ?array $index = null): array
    {
        if ($checked) {
            $member['checked'] = time();
        }
        $member = self::counted($member);
        // Each poll keeps the connection alive.
        $this->cache->put($this->key($room, "member:$conn"), $member, $this->memberTtl);

        if ($messages !== []) {
            $this->append($room, $conn, self::stamped($messages, $member['user']));
        }

        $current = (int) $this->cache->get($this->key($room, 'seq'), 0);
        $result = ['cursor' => $current, 'messages' => [], 'server' => [], 'members' => $this->users($room, fn (array $member) => true, $revoked, $index)];

        // A cursor ahead of the room (the cache was cleared), or too far behind it: start again from now.
        if ($cursor > $current || $current - $cursor > self::MAX_BACKLOG) {
            return $result + ['reset' => true];
        }

        $bytes = 0;
        $batches = [];
        for ($n = $cursor + 1; $n <= $current; $n++) {
            // A large backlog comes in parts: stop after about MAX_RESPONSE_BYTES, with the cursor here.
            if ($bytes > self::MAX_RESPONSE_BYTES) {
                $result['cursor'] = $n - 1;
                break;
            }
            // Read the next batches with one cache call. Not the whole backlog at once: the member
            // gets only about MAX_RESPONSE_BYTES of it.
            if (! array_key_exists($n, $batches)) {
                $batches = $this->batches($room, $n, min($current, $n + self::BATCH_READ - 1));
            }
            $batch = $batches[$n];
            if (! is_array($batch) || ($batch['seq'] ?? null) !== $n) {
                // The batch expired, a newer batch uses its slot, or the room was empty and forgot its
                // batches (forgetRoom()): the member was away too long. It must sync the full state again.
                return $result + ['reset' => true];
            }
            // Messages from the server go in their own list, so that members cannot fake them.
            if ($batch['from'] === self::SERVER) {
                array_push($result['server'], ...$batch['messages']);
            } elseif ($batch['from'] !== $conn) {
                array_push($result['messages'], ...$batch['messages']);
                $bytes += $batch['bytes'];
            }
        }

        return $result;
    }

    /**
     * The messages with their sender's user ID (`uid`), set by the server: a member cannot claim another
     * user.
     *
     * @param  list<array<string, mixed>>  $messages
     * @return list<array<string, mixed>>
     */
    public static function stamped(array $messages, int $userId): array
    {
        return array_map(fn (array $message) => array_replace($message, ['uid' => $userId]), $messages);
    }

    /**
     * Adds a message from the server to the room, when the room has members: false for a room without
     * members, which keeps nothing. Members get the message with their next poll, as a message from the
     * connection "server". Throws when the cache store refuses the batch (RoomMessages logs it).
     *
     * @param  array<string, mixed>  $message
     */
    public function publish(string $room, array $message): bool
    {
        if ($this->members($room) === []) {
            return false;
        }

        $this->append($room, self::SERVER, [$message]);

        return true;
    }

    /**
     * Adds a batch of messages from the connection `$from` to the room, as the next number.
     *
     * @param  list<array<string, mixed>>  $messages
     */
    private function append(string $room, string $from, array $messages): void
    {
        $this->locked($room, function () use ($room, $from, $messages): void {
            $seq = (int) $this->cache->get($this->key($room, 'seq'), 0) + 1;
            // Write the batch before the counter: a reader that sees the counter finds the batch.
            // A store that refuses the item (Memcached: 1 MB) must not move the counter.
            // `bytes`: the size of the messages, for the poll's MAX_RESPONSE_BYTES, without a new encode.
            $batch = ['seq' => $seq, 'from' => $from, 'messages' => $messages, 'bytes' => strlen((string) json_encode($messages))];
            if (! $this->cache->put($this->batchKey($room, $seq), $batch, self::BATCH_TTL)) {
                throw new RuntimeException('The cache store did not keep the relay batch.');
            }
            $this->cache->put($this->key($room, 'seq'), $seq, 86400);
            if ($from !== self::SERVER) {
                $counts = $this->byteCounts($room);
                $step = intdiv(Carbon::now()->getTimestamp(), self::BYTES_STEP);
                $counts[$step] = ($counts[$step] ?? 0) + $batch['bytes'];
                $this->cache->put($this->key($room, 'bytes'), $counts, self::BATCH_TTL + self::BYTES_STEP);
            }
        });
    }

    /**
     * False when the room keeps MAX_ROOM_BYTES of members' messages or more: the relay takes no more
     * messages of members until batches expire (the caller answers 429, and the page sends them again
     * later). The count is checked before a request and written with its batch, so requests at the same
     * moment can go over the limit by their own size. A server message always goes in.
     */
    public function hasSpace(string $room): bool
    {
        return array_sum($this->byteCounts($room)) < $this->maxRoomBytes;
    }

    /**
     * The bytes of the members' batches that can still be there: time step → bytes, for the steps of the
     * last BATCH_TTL seconds. A batch whose slot a newer batch took still counts until then.
     *
     * @return array<int, int>
     */
    private function byteCounts(string $room): array
    {
        $counts = $this->cache->get($this->key($room, 'bytes'));
        $oldest = intdiv(Carbon::now()->getTimestamp() - self::BATCH_TTL, self::BYTES_STEP);

        return is_array($counts) ? array_filter($counts, fn (mixed $bytes, mixed $step) => is_int($bytes) && $step >= $oldest, ARRAY_FILTER_USE_BOTH) : [];
    }

    /**
     * Removes a connection from a room. The last one out forgets the room: also when the others
     * timed out without a leave (a lost leave request, a laptop that sleeps), so the leave reads their
     * records. A missing index (expired, evicted) forgets nothing: it does not say that the room is empty.
     */
    public function leave(string $room, string $conn): void
    {
        $this->cache->forget($this->key($room, "member:$conn"));
        $this->locked($room, function () use ($room, $conn): void {
            $known = (array) $this->cache->get($this->key($room, 'index'), []);
            if ($known === []) {
                return;
            }
            $index = $this->live($room, array_diff($known, [$conn]));
            if ($index === []) {
                $this->forgetRoom($room);

                return;
            }
            $this->cache->put($this->key($room, 'index'), $index, 86400);
        });
    }

    /**
     * The connections of $conns whose member record is still there, with one cache read.
     *
     * @param  array<mixed>  $conns
     * @return list<string>
     */
    private function live(string $room, array $conns): array
    {
        return array_keys(array_filter($this->memberRecords($room, $conns), is_array(...)));
    }

    /**
     * Deletes the batches, the byte count and the `index` of a room with no member, under the room's lock.
     *
     * `seq` stays (one small item): the numbers go on. A connection that the index lost but that still
     * polls has an old cursor; with numbers from 1 again, it could skip the new batches up to its cursor.
     * With the numbers going on, it reads an empty slot and gets a reset in sync(). The revoked users
     * and the active-room marks have their own keys and stay too.
     */
    private function forgetRoom(string $room): void
    {
        $seq = (int) $this->cache->get($this->key($room, 'seq'), 0);
        $keys = [$this->key($room, 'index'), $this->key($room, 'bytes')];
        for ($n = max(1, $seq - self::SLOTS + 1); $n <= $seq; $n++) {
            $keys[] = $this->batchKey($room, $n);
        }
        $this->cache->deleteMultiple($keys);
    }

    /**
     * The presence data of the room's users: one entry for each user, as in a Pusher presence channel.
     *
     * @param  list<int>|null  $revoked  the room's revoked users, when the caller read them already
     * @return list<array<string, mixed>>
     */
    public function members(string $room, ?array $revoked = null): array
    {
        return $this->users($room, fn (array $member) => true, $revoked);
    }

    /**
     * The room's connections that are still there, with their records: the user, the presence data
     * (`info`), `mirror` and the time of the last request (`seen`). The RoomRegistry reads them.
     *
     * @param  array<mixed>|null  $index  the room's index, when the caller read it already
     * @return array<string, array<string, mixed>> connection → record
     */
    public function connections(string $room, ?array $index = null): array
    {
        return array_filter($this->memberRecords($room, $index ?? (array) $this->cache->get($this->key($room, 'index'), [])), is_array(...));
    }

    /**
     * The requests of a connection in the last full minute (its record from connections()). The relay
     * load of the Live sessions utility: the sum for all connections, with no write of its own.
     */
    public static function requestsLastMinute(array $record): int
    {
        $minute = self::minute();

        return match ($record['minute'] ?? null) {
            $minute => (int) ($record['lastHits'] ?? 0),
            $minute - 1 => (int) ($record['hits'] ?? 0),
            default => 0,
        };
    }

    /**
     * A connection's record after one more request: `seen` is now, `hits` counts the requests of the
     * minute `minute`, and `lastHits` keeps the count of the minute before.
     *
     * @param  array<string, mixed>  $member
     * @return array<string, mixed>
     */
    private static function counted(array $member): array
    {
        $minute = self::minute();
        if (($member['minute'] ?? null) !== $minute) {
            $member['lastHits'] = ($member['minute'] ?? null) === $minute - 1 ? (int) ($member['hits'] ?? 0) : 0;
            $member['minute'] = $minute;
            $member['hits'] = 0;
        }
        $member['hits']++;
        $member['seen'] = time();

        return $member;
    }

    /** The number of the minute now (Carbon: the tests can move the time). */
    private static function minute(): int
    {
        return intdiv(Carbon::now()->getTimestamp(), 60);
    }

    /**
     * The users with a page that uses the relay itself (not a mirror): the pages that fell back from the
     * WebSocket, or all pages when the relay is the transport.
     *
     * @return list<array<string, mixed>>
     */
    public function relayUsers(string $room): array
    {
        return $this->users($room, fn (array $member) => ! $member['mirror']);
    }

    /**
     * The users of the room's connections that pass $filter, without the users whose access the server
     * revoked: a revoked page's connection can stay until it times out (see RevokedUsers).
     *
     * @param  list<int>|null  $revoked
     * @param  array<mixed>|null  $index
     * @return list<array<string, mixed>>
     */
    private function users(string $room, callable $filter, ?array $revoked = null, ?array $index = null): array
    {
        $revoked = array_flip($revoked ?? $this->revoked->of($room));
        $users = [];
        foreach ($this->connections($room, $index) as $member) {
            if (! isset($revoked[$member['user']]) && $filter($member)) {
                $users[$member['user']] ??= $member['info'];
            }
        }

        return array_values($users);
    }

    /**
     * The records of some connections, with one cache read: connection → record, or null when it is gone.
     *
     * @param  array<mixed>  $conns
     * @return array<string, mixed>
     */
    private function memberRecords(string $room, array $conns): array
    {
        $keys = [];
        foreach ($conns as $conn) {
            $keys[$this->key($room, "member:$conn")] = (string) $conn;
        }
        if ($keys === []) {
            return [];
        }

        $records = [];
        foreach ($this->cache->many(array_keys($keys)) as $key => $record) {
            $records[$keys[$key]] = $record;
        }

        return $records;
    }

    /**
     * The batches $from to $to, with one cache read: number → batch, or null when its slot is empty.
     *
     * @return array<int, mixed>
     */
    private function batches(string $room, int $from, int $to): array
    {
        $numbers = [];
        for ($n = $from; $n <= $to; $n++) {
            $numbers[$this->batchKey($room, $n)] = $n;
        }

        $batches = [];
        foreach ($this->cache->many(array_keys($numbers)) as $key => $batch) {
            $batches[$numbers[$key]] = $batch;
        }

        return $batches;
    }

    private function key(string $room, string $part): string
    {
        return "multiplayer:relay:$room:$part";
    }

    /** The key of a batch: its slot in the room's ring buffer. */
    private function batchKey(string $room, int $seq): string
    {
        return $this->key($room, 'batch:'.($seq % self::SLOTS));
    }

    /** Runs a write under the room's lock, when the cache store has locks, and returns its result. */
    private function locked(string $room, callable $write): mixed
    {
        $store = $this->cache->getStore();
        if (! $store instanceof LockProvider) {
            return $write();
        }

        return $store->lock($this->key($room, 'lock'), 5)->betweenBlockedAttemptsSleepFor(self::LOCK_RETRY_MS)->block(3, $write);
    }
}
