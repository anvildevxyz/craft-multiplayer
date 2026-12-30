<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Http\Middleware;

use Anvildev\Multiplayer\Http\RoomRequest;
use Anvildev\Multiplayer\Rooms\Moderation;
use Closure;
use Illuminate\Http\Request;
use Symfony\Component\HttpFoundation\Response;

/**
 * Lets only moderators use the moderator actions: a logged-in user who may access the control panel and
 * has the permission "Moderate live sessions" (admins always have it). 401 without a user, 403 without
 * the permission. The co-edit permission is not necessary. See CoEditor for the two URL forms.
 */
class Moderator
{
    public function handle(Request $request, Closure $next): Response
    {
        abort_unless(Moderation::allows(RoomRequest::user()), 403);

        return $next($request);
    }
}
