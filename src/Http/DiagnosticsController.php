<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Http;

use Anvildev\Multiplayer\Diagnostics\Diagnostics;
use Anvildev\Multiplayer\Rooms\Rooms;
use Illuminate\Http\JsonResponse;

/**
 * The "Test connection" button of the plugin settings: the results of the server checks (Diagnostics)
 * as JSON, and the admin's test room for the browser checks. Only admins: the results name the hosts and
 * stores of the setup.
 */
class DiagnosticsController
{
    public function __invoke(Diagnostics $diagnostics): JsonResponse
    {
        $user = RoomRequest::user();
        abort_unless($user->isAdmin(), 403);

        $results = $diagnostics->run();

        // room: the admin's test room, for the browser checks (browser-checks.js).
        return new JsonResponse([
            'results' => $results,
            'failed' => Diagnostics::failed($results),
            'room' => Rooms::testRoom((int) $user->getCraftUserId()),
        ]);
    }
}
