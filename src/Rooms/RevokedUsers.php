<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Rooms;

use Illuminate\Contracts\Cache\Repository;

/**
 * The users whose access to a room the server revoked (AccessWatcher), for each room.
 *
 * Reverb and Pusher cannot remove a member from a presence channel: a revoked page stays subscribed
 * until it reloads, and a changed client can go on sending. The members who were there drop its
 * messages (the server message `revoked`). A member who joins later loads this list first (rooms/keep),
 * and drops them too. The HTTP relay refuses a revoked user's requests at once.
 *
 * A user leaves the list when they join the room again with access (Rooms::admit()), or ActiveRooms::TTL
 * (as long as a room's marks) after the revoke. A user whom a moderator removed is on the same
 * list, with the end of the removal time: the join rule refuses the user until then.
 */
class RevokedUsers
{
    use LockedWrites;

    public function __construct(private Repository $cache) {}

    /**
     * Puts the user on the room's list. $until: a removal by a moderator, with the time when the
     * user may join again, and $by the moderator (Rooms::member()). A later revoke does not end a removal
     * early; after the removal's end, it replaces it.
     *
     * @param  array<string, mixed>|null  $by
     */
    public function add(string $room, int $userId, ?int $until = null, ?array $by = null): void
    {
        $this->locked($this->cache, $this->key($room), function () use ($room, $userId, $until, $by): void {
            $users = $this->all($room);
            $old = $users[$userId] ?? null;
            if (self::until($old) > max($until ?? 0, ActiveRooms::now())) {
                return;
            }
            $users[$userId] = $until !== null ? ['at' => ActiveRooms::now(), 'until' => $until, 'by' => $by] : ActiveRooms::now();
            $this->put($room, $users);
        });
    }

    /**
     * Takes a user out of a room: on the room's list, then off the user's memberships and the kept
     * protected fields (the page's check before its next join, rooms/keep, has no fields to compare
     * with). The list first: a join at the same moment then sees the revoke after it records the
     * membership (Rooms::admit()). $until and $by: see add().
     *
     * @param  array<string, mixed>|null  $by
     */
    public function expel(string $room, int $userId, Memberships $memberships, ?int $until = null, ?array $by = null): void
    {
        $this->add($room, $userId, $until, $by);
        $memberships->forget($userId, $room);
        app(MemberPolicies::class)->forget($room, $userId);
    }

    /**
     * The server message `removed` for a user whom a moderator removed from the room, while the removal
     * lasts: a refused request gives it to the user's page, which then shows who removed them.
     *
     * @return array{t: 'removed', userId: int, by: array<string, mixed>|null}|null
     */
    public function removal(string $room, int $userId): ?array
    {
        $entry = $this->all($room)[$userId] ?? null;

        return self::until($entry) > ActiveRooms::now() ? ['t' => 'removed', 'userId' => $userId, 'by' => $entry['by'] ?? null] : null;
    }

    /**
     * A user with access joins the room again: false while a moderator's removal lasts, else the
     * user comes off the list. One cache read and no lock when the user is not on it.
     */
    public function readmit(string $room, int $userId): bool
    {
        $entry = $this->all($room)[$userId] ?? null;
        if ($entry === null) {
            return true;
        }
        if (self::until($entry) > ActiveRooms::now()) {
            return false;
        }

        return $this->locked($this->cache, $this->key($room), function () use ($room, $userId): bool {
            $users = $this->all($room);
            if (self::until($users[$userId] ?? null) > ActiveRooms::now()) {
                return false;
            }
            unset($users[$userId]);
            $users === [] ? $this->cache->forget($this->key($room)) : $this->put($room, $users);

            return true;
        });
    }

    public function has(string $room, int $userId): bool
    {
        return isset($this->all($room)[$userId]);
    }

    /** @return list<int> */
    public function of(string $room): array
    {
        return array_keys($this->all($room));
    }

    /**
     * Each revoke lasts ActiveRooms::TTL, a removal also until its end. The next write drops the
     * expired entries.
     *
     * @return array<int, int|array{at: int, until: int}> user ID → time of the revoke, or the removal
     */
    private function all(string $room): array
    {
        $users = $this->cache->get($this->key($room));
        $now = ActiveRooms::now();
        $since = $now - ActiveRooms::TTL;

        return is_array($users) ? array_filter($users, fn (mixed $entry) => (is_int($entry) && $entry > $since)
            || (is_array($entry) && is_int($entry['at'] ?? null) && ($entry['at'] > $since || self::until($entry) > $now))) : [];
    }

    /** @param  array<int, int|array{at: int, until: int}>  $users */
    private function put(string $room, array $users): void
    {
        $longest = max([0, ...array_map(self::until(...), $users)]);
        $this->cache->put($this->key($room), $users, max(ActiveRooms::TTL, $longest - ActiveRooms::now()));
    }

    /** The end of a removal, or 0 for a revoke. */
    private static function until(mixed $entry): int
    {
        return is_array($entry) && is_int($entry['until'] ?? null) ? $entry['until'] : 0;
    }

    private function key(string $room): string
    {
        return "multiplayer:revoked:$room";
    }
}
