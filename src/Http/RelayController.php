<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Http;

use Anvildev\Multiplayer\Relay\Relay;
use Anvildev\Multiplayer\Rooms\RoomMessages;
use Anvildev\Multiplayer\Rooms\RevokedUsers;
use Anvildev\Multiplayer\Rooms\Rooms;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;

/**
 * The endpoints of the HTTP relay: join, sync (send and poll in one request; with `leave`, also leave),
 * leave, and peek (who fell back to the relay; see RoomMessages::forward() for the bridge).
 *
 * A connection belongs to the user who joined with it. Every request checks that, and the join check
 * runs again after Relay::RECHECK_AFTER seconds.
 */
class RelayController
{
    private const int MAX_MESSAGES = 500;

    /** The largest request body, and the most bytes of messages (as JSON) in one request. */
    private const int MAX_BYTES = 512_000;

    public function join(Request $request, Rooms $rooms): JsonResponse
    {
        $user = RoomRequest::user();
        [$room, $kind, $id, $siteId] = RoomRequest::room($request, test: true);

        $member = $rooms->admit($user, $kind, $id, $siteId);
        if (! is_array($member)) {
            return RoomRequest::refused($room, (int) $user->getCraftUserId(), $member === Rooms::FULL);
        }

        $joined = app(Relay::class)->join($room, $member, $request->boolean('mirror'));
        // 429: the user has the most connections in this room. The page tries again later, when another
        // tab of the user has left.
        abort_if($joined === null, 429);

        return new JsonResponse($joined);
    }

    /**
     * The users whose page fell back to the relay (`auto` transport). A page on the WebSocket asks when
     * it joins: when there are some, it starts its mirror connection, so that they get its messages.
     * `others`: the relay pages that can answer it, as in the join answer (Relay::others()).
     */
    public function peek(Request $request, Rooms $rooms): JsonResponse
    {
        $user = RoomRequest::user();
        [$room, $kind, $id, $siteId] = RoomRequest::room($request);
        RoomRequest::access($rooms, $user, $room, $kind, $id, $siteId);

        $relay = app(Relay::class);

        return new JsonResponse(['users' => $relay->relayUsers($room), 'others' => $relay->others($room)]);
    }

    public function sync(Request $request, Rooms $rooms): JsonResponse
    {
        // A body over the limit is refused before PHP decodes it.
        abort_if(strlen((string) $request->getContent()) > self::MAX_BYTES, 413);

        $user = RoomRequest::user();
        $userId = (int) $user->getCraftUserId();
        [$room, $kind, $id, $siteId] = RoomRequest::room($request, test: true);
        $relay = app(Relay::class);

        $conn = RoomRequest::conn($request);
        $member = $relay->member($room, $conn, $userId, $index);
        // 410: the connection is gone (it did not poll for some time). The client joins again.
        abort_if($member === null, 410);
        // The server revoked the user's access: out at once, not at the next check (see RevokedUsers).
        // One read of the list for the request: the member list of the answer needs it too.
        $revoked = app(RevokedUsers::class)->of($room);
        if (in_array($userId, $revoked, true)) {
            $relay->leave($room, $conn);

            return RoomRequest::refused($room, $userId);
        }

        $role = $member['info']['role'];
        $checked = false;
        if ($relay->needsCheck($member)) {
            $joined = $rooms->join($user, $kind, $id, $siteId);
            // Refused, or the user's protected fields or role changed: the others know the old ones from the join.
            if ($joined === false || $joined['protected'] !== $member['info']['protected'] || $joined['role'] !== $role) {
                $relay->leave($room, $conn);

                return RoomRequest::refused($room, $userId);
            }
            $checked = true;
        }

        $messages = RoomRequest::messages($request, $role, self::MAX_MESSAGES, self::MAX_BYTES);
        // 429: the room keeps the most bytes that it may (Relay::MAX_ROOM_BYTES). The page sends its
        // messages again later, when batches expired. A poll without messages still gets its answer.
        abort_if($messages !== [] && ! $relay->hasSpace($room), 429);
        // A page that fell back from the WebSocket: the members on the WebSocket get its messages too
        // (`auto` transport). A mirror's messages went on the WebSocket already.
        $forward = $messages !== [] && ! $member['mirror'];
        $roomMessages = app(RoomMessages::class);
        // 429 before the relay takes the messages: the page sends them again later.
        abort_if($forward && ! $roomMessages->mayForward($userId), 429);

        $answer = $relay->sync($room, $conn, $member, max(0, (int) $request->input('cursor')), $messages, $checked, $revoked, $index);
        if ($forward) {
            $roomMessages->forward($room, $member['info'], Relay::stamped($messages, $userId));
        }
        // leave: the page sends its last messages and leaves in one request. Two separate requests at
        // page exit can arrive in either order, and a sync after the leave would be refused.
        if ($request->boolean('leave')) {
            $relay->leave($room, $conn);
        }

        return new JsonResponse($answer);
    }

    public function leave(Request $request): JsonResponse
    {
        $user = RoomRequest::user();
        [$room] = RoomRequest::room($request, test: true);
        $conn = RoomRequest::conn($request);
        $relay = app(Relay::class);

        if ($relay->member($room, $conn, (int) $user->getCraftUserId()) !== null) {
            $relay->leave($room, $conn);
        }

        return new JsonResponse(['ok' => true]);
    }
}
