<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Http;

use Anvildev\Multiplayer\Rooms\MemberPolicies;
use Anvildev\Multiplayer\Rooms\RevokedUsers;
use Anvildev\Multiplayer\Rooms\Rooms;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;

/**
 * The heartbeat of a page in a WebSocket room.
 *
 * The server checks a WebSocket member only when they subscribe. A join marks the room's root element
 * for the entry write lock (ActiveRooms) and remembers the room for the member's revoke checks
 * (Memberships), each for 12 hours. A page that stays in the room longer sends this request every 30
 * minutes: the join rule runs again and renews both (Rooms::keep()). 403: the member may not be in the room
 * any more, or must join again. The heartbeat never takes a user off the room's revoked list, and a
 * refused heartbeat records nothing: only a join does that (the channel auth, the relay join).
 *
 * The page sends the protected fields that it joined with (`protected`, from its presence data): the
 * other members know these. When the user's protected fields are others, the page must join again. A
 * user's pages can have joined with different fields, so the server compares with the page's own. A
 * page that sends none is compared with the user's last join (MemberPolicies).
 *
 * Each page also sends it once before it joins, without fields. Each answer to a user with access, also
 * the 403 "join again", lists the users whose access to the room the server revoked (RevokedUsers): the
 * page drops their messages. A revoked user who has access again gets that 403 here: the page joins, and
 * the join takes the user off the list.
 *
 * The HTTP relay needs no heartbeat: it checks each member again while they poll.
 */
class KeepController
{
    public function __invoke(Request $request, Rooms $rooms): JsonResponse
    {
        $user = RoomRequest::user();
        [$room, $kind, $id, $siteId] = RoomRequest::room($request);
        $userId = (int) $user->getCraftUserId();
        // The fields of the page's own join, else of the user's last join.
        $known = $request->input('protected');
        if (is_array($known)) {
            ksort($known);
        } else {
            $known = app(MemberPolicies::class)->of($room, $userId);
        }
        $member = $rooms->keep($user, $kind, $id, $siteId, $known);
        if ($member === Rooms::FULL || $member === Rooms::REFUSED) {
            return RoomRequest::refused($room, $userId, $member === Rooms::FULL);
        }
        $ok = is_array($member);

        return new JsonResponse(['ok' => $ok, 'revoked' => app(RevokedUsers::class)->of($room)], $ok ? 200 : 403);
    }
}
