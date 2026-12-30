<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Rooms;

use Anvildev\Multiplayer\Relay\Relay;
use Closure;
use Illuminate\Contracts\Cache\LockProvider;
use Illuminate\Contracts\Cache\LockTimeoutException;
use Illuminate\Contracts\Cache\Repository;

/**
 * Lists the active rooms and the users in them, from three sources:
 *
 *   - the HTTP relay: the connections of each room (Relay::connections()), with the time of their last
 *     request and their requests in the last minute;
 *   - the broadcaster's HTTP API for the users on the WebSocket (PresenceApi: Reverb, Pusher, Soketi),
 *     when members can be on a WebSocket (RoomMessages::hasSocket());
 *   - the recent joins (RecentJoins): the rooms to look at, the presence data of the WebSocket users, and
 *     the WebSocket users themselves when the broadcaster does not answer or has no API (Ably). These
 *     users are an estimate: a page that left early stays in the list until its join is not recent.
 *
 * As a presence channel does, the registry lists users, not members: a user with two pages in a room is
 * one entry. The users whose access the server revoked (RevokedUsers) are left out. The results stay in
 * the plugin's cache store for CACHE_TTL seconds, so a busy page does not ask the broadcaster each time.
 * A request that misses the cache makes the list under a lock: the requests at the same moment wait and
 * read it, and one that waits too long uses the recent joins (remember()).
 *
 * A user entry: id, name (null when unknown), role ('edit' unless the presence data has another),
 * transports (a list of 'websocket' and 'relay'), seen (the time when the server last saw the user: the
 * last relay request, else the last join or heartbeat; the server does not see the WebSocket messages).
 */
class RoomRegistry
{
    /** Seconds that a result stays in the cache. */
    public const int CACHE_TTL = 5;

    /** Seconds after which rooms() asks the broadcaster's API for no more rooms. */
    private const int API_TIME = 5;

    /**
     * Seconds that a request holds the lock of a list while it makes it: more than rooms() takes with a
     * slow broadcaster (API_TIME, and one answer before and after it).
     */
    private const int LOCK_TIME = 10;

    /** Seconds that the other requests wait for that list. */
    private const int LOCK_WAIT = 3;

    private const string WEBSOCKET = 'websocket';

    private const string RELAY = 'relay';

    private const string ROOMS_KEY = 'multiplayer:registry:rooms';

    private Relay $relay;

    private RecentJoins $joins;

    private RevokedUsers $revoked;

    /** Without the last three, the registry reads them in the same cache. */
    public function __construct(private Repository $cache, ?Relay $relay = null, ?RecentJoins $joins = null, ?RevokedUsers $revoked = null)
    {
        $this->relay = $relay ?? new Relay($cache);
        $this->joins = $joins ?? new RecentJoins($cache);
        $this->revoked = $revoked ?? new RevokedUsers($cache);
    }

    /**
     * The rooms that have users now, the most recent activity first. Each room: its name, kind, element
     * ID and site ID, its users (`members`), the time when the server last saw one of them (`seen`), the relay requests of
     * its connections in the last full minute (`relayRequests`), and `estimated` (true when the WebSocket
     * users come from the recent joins).
     *
     * @return list<array{room: string, kind: string, id: int, siteId: int, members: list<array<string, mixed>>, seen: ?int, relayRequests: int, estimated: bool}>
     */
    public function rooms(): array
    {
        return $this->remember(self::ROOMS_KEY, function (bool $ask): array {
            $api = $ask ? $this->api() : null;
            // The rooms with WebSocket users, as keys. Null: the broadcaster cannot tell.
            $socket = $api?->rooms();
            $socket = $socket === null ? null : array_flip($socket);
            $deadline = hrtime(true) + self::API_TIME * 1_000_000_000;

            $rooms = [];
            foreach (array_keys(array_flip($this->joins->rooms()) + ($socket ?? [])) as $room) {
                $parts = Rooms::parse((string) $room);
                if ($parts === null) {
                    continue;
                }
                // The broadcaster tells which rooms have WebSocket users: ask only for those. When it
                // stops answering, or takes too long in all, the other rooms use the recent joins.
                $users = null;
                if ($socket !== null) {
                    $users = isset($socket[$room]) ? $api->users($room) : [];
                    if ($users === null || hrtime(true) > $deadline) {
                        $socket = null;
                    }
                }
                $found = $this->collect($room, $this->joins->of($room), $users);
                if ($found['members'] !== []) {
                    [$kind, $id, $siteId] = $parts;
                    $rooms[] = ['room' => $room, 'kind' => $kind, 'id' => $id, 'siteId' => $siteId] + $found;
                }
            }
            usort($rooms, fn (array $a, array $b) => ($b['seen'] ?? 0) <=> ($a['seen'] ?? 0));

            return $rooms;
        });
    }

    /**
     * A moderator ended the session of a room: its members before now are not in the list any
     * more (their pages leave; a relay connection stays until it times out), and the room's recent joins
     * are forgotten, so a member who joins again is recorded again.
     */
    public function ended(string $room): void
    {
        $this->cache->put(self::endedKey($room), ActiveRooms::now(), RecentJoins::RECENT);
        $this->joins->forget($room);
        $this->forget($room);
    }

    /** Forgets the cached results that contain the room: the next call reads the sources again. */
    public function forget(string $room): void
    {
        $this->cache->forget(self::ROOMS_KEY);
        $this->cache->forget(self::membersKey($room));
    }

    /**
     * The users in a room now.
     *
     * @return list<array<string, mixed>>
     */
    public function members(string $room): array
    {
        return $this->remember(self::membersKey($room), fn (bool $ask): array => $this->collect(
            $room,
            $this->joins->of($room),
            $ask ? $this->api()?->users($room) : null,
        )['members']);
    }

    /**
     * The users of one room from all sources.
     *
     * @param  array<int, array{at: int, member: array<string, mixed>}>  $joins  the room's recent joins
     * @param  list<int>|null  $socketUsers  the WebSocket users from the broadcaster; null: unknown
     * @return array{members: list<array<string, mixed>>, seen: ?int, relayRequests: int, estimated: bool}
     */
    private function collect(string $room, array $joins, ?array $socketUsers): array
    {
        $members = [];
        $add = function (int $id, array $info, string $transport, ?int $seen) use (&$members, $joins): void {
            $info = $info !== [] ? $info : ($joins[$id]['member'] ?? []);
            $member = $members[$id] ?? [
                'id' => $id,
                'name' => isset($info['name']) ? (string) $info['name'] : null,
                'role' => (string) ($info['role'] ?? Rooms::EDIT),
                'transports' => [],
                'seen' => null,
            ];
            $member['transports'] = array_values(array_unique([...$member['transports'], $transport]));
            $member['seen'] = max($member['seen'] ?? 0, $seen ?? $joins[$id]['at'] ?? 0) ?: null;
            $members[$id] = $member;
        };

        $relayRequests = 0;
        foreach ($this->relay->connections($room) as $connection) {
            $relayRequests += Relay::requestsLastMinute($connection);
            // A mirror belongs to a page on the WebSocket.
            $add((int) $connection['user'], (array) $connection['info'], ($connection['mirror'] ?? false) ? self::WEBSOCKET : self::RELAY, $connection['seen'] ?? null);
        }

        $estimated = false;
        if (RoomMessages::hasSocket()) {
            if ($socketUsers === null) {
                // The broadcaster cannot tell: the recent joins that the relay does not explain.
                $socketUsers = array_keys(array_diff_key($joins, $members));
                $estimated = $socketUsers !== [];
            }
            foreach ($socketUsers as $user) {
                $add($user, [], self::WEBSOCKET, null);
            }
        }

        $members = array_diff_key($members, array_flip($this->revoked->of($room)));
        // After an end of the session: only the members with activity since it (whole seconds: a member
        // with activity in the second of the end stays, until their page leaves).
        $ended = $this->cache->get(self::endedKey($room));
        if (is_int($ended)) {
            $members = array_filter($members, fn (array $member) => ($member['seen'] ?? 0) >= $ended);
        }
        $members = array_values($members);
        $seen = max([0, ...array_map(fn (array $member) => $member['seen'] ?? 0, $members)]);

        return ['members' => $members, 'seen' => $seen ?: null, 'relayRequests' => $relayRequests, 'estimated' => $estimated];
    }

    /** The broadcaster's API, when members can be on a WebSocket and the broadcaster has one. */
    private function api(): ?PresenceApi
    {
        return RoomMessages::hasSocket() ? PresenceApi::forConnection() : null;
    }

    /**
     * The cached result, or a new one. Many pages ask at the same moment (each entry index page asks
     * every 30 s): one request makes the list under the key's lock, and the others wait for it and read
     * it, so they do not all ask the broadcaster. A request that waits too long makes its own list
     * without the broadcaster ($ask false: the recent joins), and does not put it into the cache.
     *
     * @template T
     *
     * @param  Closure(bool): T  $compute  $ask: ask the broadcaster too
     * @return T
     */
    private function remember(string $key, Closure $compute): mixed
    {
        $result = $this->cache->get($key);
        if ($result !== null) {
            return $result;
        }
        $fill = function () use ($key, $compute): mixed {
            $result = $this->cache->get($key);
            if ($result === null) {
                $result = $compute(true);
                $this->cache->put($key, $result, self::CACHE_TTL);
            }

            return $result;
        };

        $store = $this->cache->getStore();
        if (! $store instanceof LockProvider) {
            return $fill();
        }
        try {
            return $store->lock("$key:lock", self::LOCK_TIME)->block(self::LOCK_WAIT, $fill);
        } catch (LockTimeoutException) {
            return $compute(false);
        }
    }

    private static function membersKey(string $room): string
    {
        return "multiplayer:registry:members:$room";
    }

    private static function endedKey(string $room): string
    {
        return "multiplayer:registry:ended:$room";
    }
}
