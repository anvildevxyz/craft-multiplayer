<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Rooms;

use Illuminate\Contracts\Cache\Repository;

/**
 * Remembers which rooms each user joined, so that the server can tell those rooms when the user's
 * access changes (see AccessWatcher). A WebSocket server checks a member only when they join, so
 * without this a user whose access is removed keeps the room until their page reloads.
 *
 * Best effort: the list lives in the plugin's cache store for 12 hours after the last join. A join to a
 * room that the list got less than ActiveRooms::REFRESH_AFTER ago writes nothing. A write holds a short
 * lock on the user's list (LockedWrites), so two joins at the same moment keep both rooms.
 */
class Memberships
{
    use LockedWrites;

    private const int TTL = ActiveRooms::TTL;

    private const int MAX_ROOMS = 50;

    public function __construct(private Repository $cache) {}

    public function record(int $userId, string $room): void
    {
        if ($this->isRecent($this->all($userId), $room)) {
            return;
        }

        $this->locked($this->cache, $this->key($userId), function () use ($userId, $room): void {
            $rooms = $this->all($userId);
            if ($this->isRecent($rooms, $room)) {
                return;
            }
            $rooms[$room] = ActiveRooms::now();
            arsort($rooms);
            $this->cache->put($this->key($userId), array_slice($rooms, 0, self::MAX_ROOMS, true), self::TTL);
        });
    }

    /** Tells if the user joined the room (in the last TTL seconds). One cache read. */
    public function has(int $userId, string $room): bool
    {
        return isset($this->all($userId)[$room]);
    }

    /**
     * Tells if a page of the user is in the room now, as far as the server knows: the user joined it in
     * the last RecentJoins::RECENT seconds. A page that stays in a room joins again or sends its
     * heartbeat before that time ends. One cache read.
     */
    public function isCurrent(int $userId, string $room): bool
    {
        return ($this->all($userId)[$room] ?? 0) > ActiveRooms::now() - RecentJoins::RECENT;
    }

    /** @return list<string> */
    public function roomsOf(int $userId): array
    {
        return array_keys($this->all($userId));
    }

    /**
     * The rooms of many users with one cache read. Users without rooms are left out.
     *
     * @param  list<int>  $userIds
     * @return array<int, list<string>> user ID → rooms
     */
    public function roomsOfMany(array $userIds): array
    {
        if ($userIds === []) {
            return [];
        }
        $keys = array_combine(array_map($this->key(...), $userIds), $userIds);
        $result = [];
        foreach ($this->cache->many(array_keys($keys)) as $key => $rooms) {
            $rooms = array_keys($this->valid($rooms));
            if ($rooms !== []) {
                $result[$keys[$key]] = $rooms;
            }
        }

        return $result;
    }

    /** Takes the room off the user's list. One cache read and no lock when the room is not on it. */
    public function forget(int $userId, string $room): void
    {
        if (! $this->has($userId, $room)) {
            return;
        }

        $this->locked($this->cache, $this->key($userId), function () use ($userId, $room): void {
            $rooms = $this->all($userId);
            unset($rooms[$room]);
            $rooms === [] ? $this->cache->forget($this->key($userId)) : $this->cache->put($this->key($userId), $rooms, self::TTL);
        });
    }

    /** @param  array<string, int>  $rooms */
    private function isRecent(array $rooms, string $room): bool
    {
        return ($rooms[$room] ?? 0) > ActiveRooms::now() - ActiveRooms::REFRESH_AFTER;
    }

    /** @return array<string, int> The user's rooms that are not expired: room → when the user joined. */
    private function all(int $userId): array
    {
        return $this->valid($this->cache->get($this->key($userId)));
    }

    /** @return array<string, int> */
    private function valid(mixed $rooms): array
    {
        $since = ActiveRooms::now() - self::TTL;

        return is_array($rooms) ? array_filter($rooms, fn (mixed $at) => is_int($at) && $at > $since) : [];
    }

    private function key(int $userId): string
    {
        return "multiplayer:member-rooms:$userId";
    }
}
