<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Http;

use Anvildev\Multiplayer\Relay\Relay;
use Anvildev\Multiplayer\Rooms\RevokedUsers;
use Anvildev\Multiplayer\Rooms\Rooms;
use CraftCms\Cms\Element\Contracts\ElementInterface;
use CraftCms\Cms\User\Contracts\CraftUser;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;

/**
 * The first checks of the plugin's room actions: the signed-in user and the room of the request.
 */
final class RoomRequest
{
    /** The signed-in user, on Craft's auth guard. 401 without one. */
    public static function user(): CraftUser
    {
        $user = Rooms::signedIn();
        abort_if($user === null, 401);

        return $user;
    }

    /**
     * The room of the request (the input `room`) and its parts. 422 when it is not a room name. $test: also
     * the test room (Rooms::split()); only the relay takes it.
     *
     * The page sends the room name without the `presence-` prefix: only the broadcaster's channel names
     * have it (AuthController). So a name with the prefix gets 422 too.
     *
     * @return array{0: string, 1: string, 2: int, 3: int} the room, its kind, the element ID, the site ID
     */
    public static function room(Request $request, bool $test = false): array
    {
        $room = $request->input('room');
        $parts = is_string($room) && ! str_starts_with($room, 'presence-') ? ($test ? Rooms::split($room) : Rooms::parse($room)) : null;
        abort_if($parts === null, 422);

        return [$room, ...$parts];
    }

    /**
     * The user's access to the room (Rooms::access()): 403 when the user may not be in it, or when the
     * server revoked the user's access (RevokedUsers).
     *
     * @return array{element: ElementInterface, role: string}
     */
    public static function access(Rooms $rooms, CraftUser $user, string $room, string $kind, int $id, int $siteId): array
    {
        $access = $rooms->access($user, $kind, $id, $siteId);
        abort_if($access === null || app(RevokedUsers::class)->has($room, (int) $user->getCraftUserId()), 403);

        return $access;
    }

    /** The relay connection of the request (the input `conn`). 422 when it is not a string. */
    public static function conn(Request $request): string
    {
        $conn = $request->input('conn');
        abort_unless(is_string($conn), 422);

        return $conn;
    }

    /**
     * The member's messages of the request (the input `messages`): 422 when it is not a list of at most
     * $max messages, or when a message has a server's type; 413 when the messages are more than $maxBytes
     * of JSON; 403 for a document update of a watcher (Relay::refusal()).
     *
     * @return list<array<string, mixed>>
     */
    public static function messages(Request $request, string $role, int $max, int $maxBytes): array
    {
        $messages = $request->input('messages', []);
        abort_unless(is_array($messages) && array_is_list($messages) && count($messages) <= $max, 422);
        // The size of the messages, not of the request body: PHP gives no body for a multipart request,
        // and the input can come from the query string. The flags give the size of the browser's JSON.
        $json = json_encode($messages, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
        abort_if($json === false, 422);
        abort_if(strlen($json) > $maxBytes, 413);
        foreach ($messages as $message) {
            $refusal = Relay::refusal($role, $message);
            if ($refusal !== null) {
                abort($refusal);
            }
        }

        return $messages;
    }

    /**
     * 403 for a member whom the server refused in the room. For a removed user, the answer has the server
     * message `removed` (with the moderator): the page shows who removed them. For a room that is
     * full ($full), it has `full: true`: the page edits alone and says why.
     */
    public static function refused(string $room, int $userId, bool $full = false): JsonResponse
    {
        $removed = app(RevokedUsers::class)->removal($room, $userId);
        if ($removed !== null) {
            return new JsonResponse(['server' => $removed], 403);
        }

        return new JsonResponse($full ? ['ok' => false, 'full' => true] : ['ok' => false], 403);
    }
}
