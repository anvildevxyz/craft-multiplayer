<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Rooms;

use Illuminate\Contracts\Cache\Repository;

/**
 * The recent joins of each room: which users joined it in the last RECENT seconds, with their presence
 * data. The RoomRegistry finds the rooms with them, and uses them for the WebSocket members when the
 * broadcaster cannot tell.
 *
 * Each room has its own key and lock. Each join writes the user's entry with its time: the Live sessions
 * utility shows that time. A small index lists the rooms; a join writes it only when the room is new in
 * it or its entry is older than ActiveRooms::REFRESH_AFTER.
 */
class RecentJoins
{
    use LockedWrites;

    /**
     * A join is recent for this long. A WebSocket page sends its heartbeat every 30 minutes (rooms/keep),
     * and the heartbeat records a join, so a page that is still in the room always has a recent join.
     */
    public const int RECENT = 2700;

    private const string INDEX = 'multiplayer:room-joins';

    public function __construct(private Repository $cache) {}

    /** @param  array<string, mixed>  $member  the user's presence data (Rooms::member()) */
    public function record(string $room, int $userId, array $member): void
    {
        $this->locked($this->cache, $this->key($room), function () use ($room, $userId, $member): void {
            $users = $this->of($room);
            $users[$userId] = ['at' => ActiveRooms::now(), 'member' => $member];
            $this->cache->put($this->key($room), $users, self::RECENT);
        });

        if (! $this->isFresh($this->recent($this->cache->get(self::INDEX))[$room] ?? 0)) {
            $this->locked($this->cache, self::INDEX, function () use ($room): void {
                $rooms = $this->recent($this->cache->get(self::INDEX));
                $rooms[$room] = ActiveRooms::now();
                $this->cache->put(self::INDEX, $rooms, self::RECENT);
            });
        }
    }

    /** Forgets the recent joins of a room (a moderator ended its session). */
    public function forget(string $room): void
    {
        $this->cache->forget($this->key($room));
    }

    /** @return list<string> the rooms with a recent join */
    public function rooms(): array
    {
        return array_keys($this->recent($this->cache->get(self::INDEX)));
    }

    /**
     * The recent joins of a room: user ID → the time of the join and the user's presence data.
     *
     * @return array<int, array{at: int, member: array<string, mixed>}>
     */
    public function of(string $room): array
    {
        $users = $this->cache->get($this->key($room));

        return is_array($users) ? array_filter($users, fn (mixed $join) => is_array($join) && $this->isRecent($join['at'] ?? null)) : [];
    }

    private function isFresh(int $at): bool
    {
        return $at > ActiveRooms::now() - ActiveRooms::REFRESH_AFTER;
    }

    private function isRecent(mixed $at): bool
    {
        return is_int($at) && $at > ActiveRooms::now() - self::RECENT;
    }

    /**
     * The rooms of the index with a recent join: room → the time of the index entry.
     *
     * @return array<string, int>
     */
    private function recent(mixed $index): array
    {
        return is_array($index) ? array_filter($index, $this->isRecent(...)) : [];
    }

    private function key(string $room): string
    {
        return "multiplayer:room-joins:$room";
    }
}
