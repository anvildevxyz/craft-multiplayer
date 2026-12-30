<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Rooms;

use Illuminate\Contracts\Cache\LockProvider;
use Illuminate\Contracts\Cache\LockTimeoutException;
use Illuminate\Contracts\Cache\Repository;

/**
 * Runs the read, change, write of one cache key under a short lock on that key, when the store has
 * locks. Two writes at the same moment then run one after the other, and neither drops the other's
 * change. If the lock waits too long, the write runs anyway: a join must
 * not fail because of a busy key.
 */
trait LockedWrites
{
    /** Returns the result of $write. */
    private function locked(Repository $cache, string $key, callable $write): mixed
    {
        $store = $cache->getStore();
        if (! $store instanceof LockProvider) {
            return $write();
        }

        try {
            return $store->lock("$key:lock", 5)->block(3, $write);
        } catch (LockTimeoutException) {
            return $write();
        }
    }
}
