<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Rooms;

use Illuminate\Contracts\Cache\Repository;

/**
 * The protected fields (FieldPolicy) that each member got with their last join to a room. The members
 * read them from the presence data of that join, which does not change during the session. When a
 * user's protected fields change (a group, a permission), the server compares them with these, and
 * takes the user out of the room (AccessWatcher, KeepController): the page joins again with the new
 * fields. A revoke or a removal forgets them: the user's next join starts new.
 *
 * Best effort, as Memberships: the plugin's cache store, 12 hours after the last join. A join with the
 * same fields writes only when the record is older than ActiveRooms::REFRESH_AFTER: the record lasts
 * as long as the user's membership (Memberships), which a join renews in the same way.
 */
class MemberPolicies
{
    private const int TTL = ActiveRooms::TTL;

    public function __construct(private Repository $cache) {}

    /** @param  array<string, string>  $paths */
    public function remember(string $room, int $userId, array $paths): void
    {
        $now = ActiveRooms::now();
        $known = $this->record($room, $userId);
        if ($known === null || $known['paths'] !== $paths || $known['at'] <= $now - ActiveRooms::REFRESH_AFTER) {
            $this->cache->put($this->key($room, $userId), ['paths' => $paths, 'at' => $now], self::TTL);
        }
    }

    /**
     * The protected fields of the user's last join to the room, or null when the server does not know it.
     *
     * @return array<string, string>|null
     */
    public function of(string $room, int $userId): ?array
    {
        return $this->record($room, $userId)['paths'] ?? null;
    }

    /**
     * Tells if the user's protected fields are other than at their last join.
     *
     * @param  array<string, string>  $paths  the protected fields now
     */
    public function changed(string $room, int $userId, array $paths): bool
    {
        $known = $this->of($room, $userId);

        return $known !== null && $known !== $paths;
    }

    public function forget(string $room, int $userId): void
    {
        $this->cache->forget($this->key($room, $userId));
    }

    /**
     * The record of the user's last join: the protected fields and the time of the write, or null.
     *
     * @return array{paths: array<string, string>, at: int}|null
     */
    private function record(string $room, int $userId): ?array
    {
        $record = $this->cache->get($this->key($room, $userId));

        return is_array($record) && is_array($record['paths'] ?? null) && is_int($record['at'] ?? null) ? $record : null;
    }

    private function key(string $room, int $userId): string
    {
        return "multiplayer:policy:$room:$userId";
    }
}
