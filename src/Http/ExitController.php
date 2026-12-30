<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Http;

use Anvildev\Multiplayer\Relay\Relay;
use Anvildev\Multiplayer\Rooms\RoomMessages;
use Anvildev\Multiplayer\Rooms\Rooms;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;

/**
 * The last messages of a WebSocket page that leaves.
 *
 * A page sends its last edit on the WebSocket just before it unloads, and the browser can drop a message
 * that is still in the socket's buffer then. Only a `keepalive` request is sure to go out. So the page
 * also sends its last messages here, and the server forwards them to the room (RoomMessages::forward()).
 * A member that got them on the WebSocket too ignores the copy: Yjs applies an update once.
 */
class ExitController
{
    private const int MAX_MESSAGES = 100;

    /** The largest request body, and the most bytes of messages: browsers limit a keepalive request to 64 KB. */
    private const int MAX_BYTES = 64_000;

    public function __invoke(Request $request, Rooms $rooms, RoomMessages $messages): JsonResponse
    {
        // A body over the limit is refused before PHP decodes it.
        abort_if(strlen((string) $request->getContent()) > self::MAX_BYTES, 413);

        $user = RoomRequest::user();
        [$room, $kind, $id, $siteId] = RoomRequest::room($request);
        $access = RoomRequest::access($rooms, $user, $room, $kind, $id, $siteId);

        $list = RoomRequest::messages($request, $access['role'], self::MAX_MESSAGES, self::MAX_BYTES);

        $member = Rooms::member($user);
        abort_unless($messages->mayForward($member['id'], exit: true), 429);
        $messages->forward($room, $member, Relay::stamped($list, $member['id']), exit: true);

        return new JsonResponse(['ok' => true]);
    }
}
