<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Http;

use Anvildev\Multiplayer\Multiplayer;
use Anvildev\Multiplayer\Rooms\IndexPresence;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;

/**
 * The entry index presence: the page script of an entry index sends the IDs of its rows, one
 * request for the page, and gets the users who edit these entries now (IndexPresence).
 *
 * Answer: { enabled: true, entries: { "<id>": [{ id, name, url }] } }; { enabled: false } when the
 * transport is off. 422 when `ids` is not a list of at most IndexPresence::MAX_IDS positive integers.
 */
class IndexPresenceController
{
    public function __invoke(Request $request, IndexPresence $presence): JsonResponse
    {
        $user = RoomRequest::user();
        $ids = $request->input('ids');
        abort_unless(is_array($ids) && array_is_list($ids) && count($ids) <= IndexPresence::MAX_IDS, 422);
        abort_unless(array_all($ids, fn (mixed $id) => is_int($id) && $id > 0), 422);

        if (! Multiplayer::settings()->hasTransport()) {
            return new JsonResponse(['enabled' => false]);
        }

        // An object also when it is empty: `{}`, not `[]`.
        return new JsonResponse(['enabled' => true, 'entries' => (object) $presence->of($user, $ids)]);
    }
}
