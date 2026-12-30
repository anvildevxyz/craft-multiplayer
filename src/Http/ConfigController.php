<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Http;

use Anvildev\Multiplayer\Http\Middleware\CoEditor;
use Anvildev\Multiplayer\Multiplayer;
use Anvildev\Multiplayer\Rooms\ClientConnection;
use Anvildev\Multiplayer\Rooms\RoomKind;
use Anvildev\Multiplayer\Rooms\Rooms;
use Illuminate\Http\JsonResponse;
use Illuminate\Support\Facades\Gate;

/**
 * Tells the control panel script how to reach the room, and which kinds of rooms are on. Never sends
 * a secret. The transport comes from the plugin settings (see Settings::$transport).
 */
class ConfigController
{
    public function __invoke(): JsonResponse
    {
        $user = Rooms::signedIn();
        $gate = $user !== null ? Gate::forUser($user) : null;
        if ($gate === null || ! $gate->allows('accessCp')) {
            abort(403);
        }

        $settings = Multiplayer::settings();
        // Every answer has the kinds of rooms: the page finds its room from them, also when the user
        // edits alone (the bar tells them why).
        $enabled = $settings->roomKinds();
        $common = [
            'kinds' => array_values(array_map(fn (RoomKind $kind) => $kind->toArray($enabled[$kind->name]), Rooms::kinds())),
            'idleTimeout' => $settings->idleTimeout,
            'showCarets' => $settings->showCarets,
            'authorColors' => $settings->authorColors,
            'softLocks' => $settings->softLocks,
            'softLockIdle' => $settings->softLockIdle,
            'anchoredComments' => $settings->anchoredComments,
            // The bar shows the moderator actions to a moderator.
            'moderate' => $gate->allows(Multiplayer::MODERATE_PERMISSION),
            'claims' => $settings->claims,
            'claimMaxTime' => $settings->claimMaxTime,
        ];

        // A watcher has no co-edit permission: the join rule gives the role.
        if (! CoEditor::allows($user, watch: true)) {
            return new JsonResponse(['enabled' => false, 'denied' => true, 'reason' => 'You do not have permission to co-edit.'] + $common);
        }

        if (! $settings->hasTransport()) {
            return new JsonResponse(['enabled' => false, 'reason' => 'The multiplayer transport is off.'] + $common);
        }

        $mode = $settings->transport;
        // Milliseconds between polls while the room is active, and while it is quiet.
        $http = ['active' => $settings->pollActive, 'quiet' => $settings->pollQuiet];

        if ($mode !== 'http') {
            $echo = ClientConnection::options();
            if ($echo !== null) {
                // `auto`: a page whose WebSocket does not connect falls back to the HTTP relay, and the
                // server bridges the two (RoomMessages::forward()).
                $fallback = $mode === 'auto'
                    ? ['fallback' => ['http' => $http]]
                    : [];

                return new JsonResponse(['enabled' => true, 'mode' => 'echo'] + $common + $echo + $fallback);
            }
            if ($mode === 'echo') {
                $name = config('broadcasting.default');

                return new JsonResponse(['enabled' => false, 'reason' => "Broadcast connection “{$name}” has no Pusher protocol."] + $common);
            }
        }

        return new JsonResponse([
            'enabled' => true,
            'mode' => 'http',
            'http' => $http,
        ] + $common);
    }
}
