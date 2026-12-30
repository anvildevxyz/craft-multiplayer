<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Http;

use Anvildev\Multiplayer\Rooms\Rooms;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Broadcast;
use Symfony\Component\HttpFoundation\Response;

/**
 * Laravel Echo's channel auth endpoint for the co-editing rooms and the test room (Rooms::split()).
 *
 * The plugin has its own endpoint, so the app does not need `channels:` in bootstrap/app.php,
 * and the check runs on Craft's auth guard, not on the app's default guard.
 */
class AuthController
{
    public function __invoke(Request $request, Rooms $rooms): Response
    {
        $channel = $request->input('channel_name');

        if (! is_string($channel) || Rooms::split($channel) === null || ! is_string($request->input('socket_id'))) {
            abort(403);
        }

        $broadcaster = Broadcast::connection();
        $rooms->register($broadcaster);

        $result = $broadcaster->auth($request);

        // The log and null broadcasters authorize nothing. Refuse instead of an empty 200.
        if ($result === null || $result === '') {
            abort(403);
        }

        return $result instanceof Response ? $result : new JsonResponse($result);
    }
}
