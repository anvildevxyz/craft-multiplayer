<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Relay;

use Anvildev\Multiplayer\Multiplayer;
use CraftCms\Cms\GarbageCollection\Events\RunningGarbageCollection;
use Illuminate\Cache\DatabaseStore;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\Log;
use Throwable;

/**
 * Deletes the plugin's expired items from a database cache store, when Craft collects garbage.
 *
 * Laravel's database store deletes an expired item only when something reads that key again. The
 * relay's ring buffer limits the keys of a room, but a room that nobody opens again keeps its last
 * keys (batches, connections, the counter), and so do the member lists of users. This removes them.
 *
 * Other stores need nothing: Redis and Memcached expire keys themselves. The file store has no index
 * of its keys, so it keeps at most Relay::SLOTS batch files for each room that was used.
 */
class CacheGarbage
{
    public function collect(RunningGarbageCollection $event): void
    {
        try {
            $this->prune();
        } catch (Throwable $e) {
            Log::warning("[multiplayer] Cannot delete expired cache items: {$e->getMessage()}");
        }
    }

    /** Deletes the expired plugin items and returns how many, or null when the store is not a database store. */
    public function prune(?string $storeName = null): ?int
    {
        $storeName ??= Multiplayer::cacheStoreName();
        $store = Cache::store($storeName)->getStore();

        if (! $store instanceof DatabaseStore) {
            return null;
        }

        $table = (string) config("cache.stores.$storeName.table", 'cache');
        $connection = $store->getConnection();
        // The prefix is text, not a pattern: escape LIKE's wildcards. The ESCAPE clause names the escape
        // character, because only MySQL and PostgreSQL have a default one (a backslash).
        $prefix = str_replace(['!', '%', '_'], ['!!', '!%', '!_'], $store->getPrefix().'multiplayer:');

        return $connection
            ->table($table)
            ->whereRaw($connection->getQueryGrammar()->wrap('key')." like ? escape '!'", [$prefix.'%'])
            ->where('expiration', '<=', time())
            ->delete();
    }
}
