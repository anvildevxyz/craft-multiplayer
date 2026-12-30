<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Rooms;

use CraftCms\Cms\Database\Table;
use Illuminate\Contracts\Cache\Repository;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\DB;

/**
 * Remembers which root elements had a co-editing room recently, so that the write lock runs only for
 * them (see EntryWriteLock). The root is the element at the top of the owner chain: the entry of a
 * live entry or of a shared draft, the asset, or the user. rootOf() finds it, for the join and for the
 * write lock.
 *
 * A join marks the root (Rooms::admit(), on both transports). The mark lasts TTL seconds after the last
 * join or heartbeat: a WebSocket member is checked only when they join, so the mark must outlast a
 * long session. A stale mark only means that the lock runs for a save that does not need it.
 *
 * Joins come often (the HTTP relay checks each member every Relay::RECHECK_AFTER seconds), so a mark
 * that is younger than REFRESH_AFTER is not written again: one cache read, no write. The mark then
 * lasts at least TTL - REFRESH_AFTER seconds after the last join.
 *
 * A nested entry on its own edit page has a room too. Its join marks the root, for the write lock, and
 * the room's own element (the nested entry, or its shared draft): the nested mark. Only a nested element
 * with this mark gets the save messages (SaveListener). All nested marks are in one cache key, and an
 * instance keeps them for NESTED_MEMO seconds: a save of an entry with many Matrix blocks reads them
 * one time, with no database query.
 */
class ActiveRooms
{
    use LockedWrites;

    public const int TTL = 43_200;

    /** A mark younger than this is not written again. */
    public const int REFRESH_AFTER = 600;

    /** An instance reads the nested marks again after this many seconds. */
    public const int NESTED_MEMO = 2;

    /** The most nested marks: the newest stay. */
    public const int MAX_NESTED = 2000;

    private const string ANY = 'multiplayer:active:any';

    private const string NESTED = 'multiplayer:active:nested';

    /** @var array<int, int>|null The nested marks as this instance read them: element ID => time. */
    private ?array $nested = null;

    private int $nestedAt = 0;

    public function __construct(private Repository $cache) {}

    /**
     * Marks a root element as having a room, and with $nestedId the room's own nested element. The marks
     * hold the time they were written.
     */
    public function mark(int $rootId, ?int $nestedId = null): void
    {
        $now = self::now();
        $fresh = fn (mixed $at): bool => is_int($at) && $at > $now - self::REFRESH_AFTER;
        $marks = $this->cache->many([$this->key($rootId), self::ANY, ...($nestedId === null ? [] : [self::NESTED])]);
        $nested = $marks[self::NESTED] ?? null;
        unset($marks[self::NESTED]);

        $stale = array_filter($marks, fn (mixed $at) => ! $fresh($at));
        if ($stale !== []) {
            $this->cache->putMany(array_fill_keys(array_keys($stale), $now), self::TTL);
        }
        if ($nestedId !== null && ! $fresh(is_array($nested) ? $nested[$nestedId] ?? null : null)) {
            $this->markNested($nestedId, $now);
        }
    }

    /** Writes a nested mark under the lock of the key: two joins at the same moment keep both marks. */
    private function markNested(int $id, int $now): void
    {
        $this->nested = $this->locked($this->cache, self::NESTED, function () use ($id, $now): array {
            $marks = [$id => $now] + self::valid($this->cache->get(self::NESTED), $now);
            arsort($marks);
            $marks = array_slice($marks, 0, self::MAX_NESTED, true);
            $this->cache->put(self::NESTED, $marks, self::TTL);

            return $marks;
        });
        $this->nestedAt = $now;
    }

    /**
     * True when this nested element had a room of its own recently. No database query, and one cache read
     * for all nested elements that the instance asks about in NESTED_MEMO seconds.
     */
    public function hasNested(int $id): bool
    {
        return isset($this->nestedMarks()[$id]);
    }

    /** @return list<int> The nested elements that had a room of their own recently. */
    public function nestedIds(): array
    {
        return array_keys($this->nestedMarks());
    }

    /** @return array<int, int> */
    private function nestedMarks(): array
    {
        $now = self::now();
        if ($this->nested === null || abs($now - $this->nestedAt) >= self::NESTED_MEMO) {
            $this->nested = self::valid($this->cache->get(self::NESTED), $now);
            $this->nestedAt = $now;
        }

        return $this->nested;
    }

    /** @return array<int, int> The marks that are not expired. */
    private static function valid(mixed $marks, int $now): array
    {
        return is_array($marks) ? array_filter($marks, fn (mixed $at) => is_int($at) && $at > $now - self::TTL) : [];
    }

    /** True when any root element had a room recently: one cache read, no database query. */
    public function any(): bool
    {
        return (bool) $this->cache->get(self::ANY, false);
    }

    /** True when this root element had a room recently. */
    public function has(int $rootId): bool
    {
        return (bool) $this->cache->get($this->key($rootId), false);
    }

    /**
     * The root element of an element: follows drafts and copies to their canonical element, and nested
     * elements (Matrix and Content Block entries, Content Blocks, Addresses) to their primary owner, up to
     * the top. One query for each step, and no element is loaded. At most 20 steps, against a loop in bad
     * data.
     */
    public static function rootOf(int $id): int
    {
        for ($step = 0; $step < 20; $step++) {
            $row = DB::table(Table::ELEMENTS, 'e')
                ->leftJoin(Table::ENTRIES.' as en', 'en.id', '=', 'e.id')
                ->leftJoin(Table::CONTENTBLOCKS.' as cb', 'cb.id', '=', 'e.id')
                ->leftJoin(Table::ADDRESSES.' as a', 'a.id', '=', 'e.id')
                ->where('e.id', $id)
                ->first(['e.canonicalId', 'en.primaryOwnerId as entryOwner', 'cb.primaryOwnerId as blockOwner', 'a.primaryOwnerId as addressOwner']);

            $next = $row?->canonicalId ?? $row?->entryOwner ?? $row?->blockOwner ?? $row?->addressOwner;
            if ($next === null) {
                return $id;
            }
            $id = (int) $next;
        }

        return $id;
    }

    /** The time now. Carbon: the tests can move the time, as for the cache's TTL. */
    public static function now(): int
    {
        return Carbon::now()->getTimestamp();
    }

    private function key(int $rootId): string
    {
        return "multiplayer:active:$rootId";
    }
}
