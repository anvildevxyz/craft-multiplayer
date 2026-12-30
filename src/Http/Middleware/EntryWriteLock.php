<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Http\Middleware;

use Anvildev\Multiplayer\Multiplayer;
use Anvildev\Multiplayer\Rooms\ActiveRooms;
use Closure;
use CraftCms\Cms\Cms;
use Illuminate\Contracts\Cache\LockProvider;
use Illuminate\Contracts\Cache\LockTimeoutException;
use Illuminate\Http\Request;
use Symfony\Component\HttpFoundation\Response;
use Throwable;

/**
 * Runs the element write actions of one entry one after the other.
 *
 * In a co-editing room, the members' autosaves start at almost the same time: an edit reaches all
 * screens at once. When two members' provisional drafts are made at the same moment, both copy the
 * entry's nested-element ownership rows, and MySQL can end one of the two with a deadlock (HTTP 500).
 * A save of a card in a slideout can collide with another member's draft save the same way.
 *
 * This middleware finds the root entry of the request (the canonical entry at the top of the owner
 * chain) and holds a cache lock for it while the action runs. If the lock waits too long or the cache
 * store fails, the action runs anyway: the lock may make a save slower, never fail.
 *
 * It is in Craft's `craft.cp` group only, and it locks only for a logged-in user: the group runs before
 * Craft's `auth` middleware, and a request without a session must not hold a lock.
 *
 * It locks only for root elements that had a co-editing room recently (ActiveRooms). When no element
 * had a room, a write action costs one cache read and no database query.
 */
class EntryWriteLock
{
    /**
     * The actions that write elements: the end of their route URI, after the action trigger.
     *
     * The bulk actions (`elements/bulk-duplicate`, `delete-elements/delete`) name a list of elements. The
     * lock is for the root of the first one: the nested entries of one field (a Matrix field in index
     * view) have the same root. Elements of an index page with other roots run without the lock.
     */
    public const array ACTIONS = [
        'elements/save',
        'elements/save-nested-element-for-derivative',
        'elements/save-draft',
        'elements/ensure-draft',
        'elements/apply-draft',
        'elements/delete-draft',
        'elements/delete',
        'elements/delete-for-site',
        'elements/revert',
        'elements/duplicate',
        'elements/bulk-duplicate',
        'delete-elements/delete',
        'matrix/create-entry',
        'nested-elements/reorder',
        'nested-elements/delete',
        'multiplayer/cards/adopt',
        'multiplayer/cards/rebase',
    ];

    /** The longest time that an action holds the lock, and the longest wait for it, in seconds. */
    private const int HOLD = 30;

    private const int WAIT = 10;

    public function handle(Request $request, Closure $next): Response
    {
        if (! $request->isMethod('POST') || ! Multiplayer::settings()->writeLockEnabled()) {
            return $next($request);
        }

        // The matched route's URI pattern (`{cpTrigger}/{actionTrigger}/elements/save-draft`), not the
        // request path: only action routes match.
        $uri = (string) $request->route()?->uri();
        if (! array_any(self::ACTIONS, fn (string $action) => str_ends_with($uri, "{actionTrigger}/$action"))) {
            return $next($request);
        }

        try {
            $root = $this->activeRoot($request);
        } catch (Throwable $e) {
            // The cache store failed: the lock may make a save slower, never fail.
            report($e);
            $root = null;
        }

        return $root === null ? $next($request) : $this->locked($root, $request, $next);
    }

    /** The root element to lock, or null when the request needs no lock. */
    private function activeRoot(Request $request): ?int
    {
        // No room anywhere: nothing to serialize. One cache read, before any database query.
        $active = app(ActiveRooms::class);
        if (! $active->any() || ! auth(Cms::config()->security->getAuthGuard())->check()) {
            return null;
        }

        $root = $this->rootId($request);

        return $root !== null && $active->has($root) ? $root : null;
    }

    /**
     * Runs the action under the lock of the root. The action runs one time in all cases: without the
     * lock when the lock waits too long or the cache store fails before the action, and with its own
     * response when the store fails at the release.
     */
    private function locked(int $root, Request $request, Closure $next): Response
    {
        $ran = false;
        $response = null;
        try {
            $store = Multiplayer::cache()->getStore();
            if ($store instanceof LockProvider) {
                $store->lock("multiplayer:write:$root", self::HOLD)->block(self::WAIT, function () use (&$ran, &$response, $request, $next): void {
                    $ran = true;
                    $response = $next($request);
                });
            }
        } catch (LockTimeoutException) {
            // The lock waited too long: the action runs without it.
        } catch (Throwable $e) {
            // The action itself failed: its error goes on.
            if ($ran && $response === null) {
                throw $e;
            }
            // The cache store failed, before the action or at the release of the lock.
            report($e);
        }

        return $ran ? $response : $next($request);
    }

    /**
     * The root entry of the request: from its element, owner or canonical ID, or from the first element
     * of a bulk action (`elementIds` of delete-elements/delete, `elements` of elements/bulk-duplicate).
     */
    private function rootId(Request $request): ?int
    {
        foreach (['elementId', 'ownerId', 'canonicalId', 'elementIds.0', 'elements.0.id'] as $param) {
            $id = $request->input($param);
            if (is_numeric($id) && (int) $id > 0) {
                return ActiveRooms::rootOf((int) $id);
            }
        }

        return null;
    }
}
