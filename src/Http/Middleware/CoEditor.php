<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Http\Middleware;

use Anvildev\Multiplayer\Http\RoomRequest;
use Anvildev\Multiplayer\Multiplayer;
use Anvildev\Multiplayer\Rooms\Rooms;
use Closure;
use CraftCms\Cms\User\Contracts\CraftUser;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Gate;
use Symfony\Component\HttpFoundation\Response;

/**
 * Lets only co-editors use the plugin's actions: a logged-in user who may access the control panel and
 * has the "co-edit" permission (admins always have it). With the parameter `watch` (`CoEditor:watch`),
 * a user who may watch passes too: the actions that join a room and read it. The actions that
 * write stay for co-editors. The room's own check (Rooms::access()) gives each user their role.
 *
 * Craft registers plugin action routes twice: under the control panel's action trigger, with `auth` and
 * `can:accessCp`, and under the site's action trigger without them. This middleware gives both the
 * same rule.
 */
class CoEditor
{
    public function handle(Request $request, Closure $next, ?string $watch = null): Response
    {
        // 401 without a user, 403 without the permission.
        abort_unless(self::allows(RoomRequest::user(), $watch === 'watch'), 403);

        return $next($request);
    }

    /**
     * Tells if the user may access the control panel and co-edit, or (with $watch) watch: the rule of
     * the actions, and of the config answer (ConfigController).
     */
    public static function allows(CraftUser $user, bool $watch): bool
    {
        $gate = Gate::forUser($user);

        return $gate->allows('accessCp') && ($gate->allows(Multiplayer::PERMISSION) || ($watch && Rooms::mayWatchAny($user, $gate)));
    }
}
