<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Http;

use Anvildev\Multiplayer\Rooms\CardLists;
use Anvildev\Multiplayer\Rooms\FieldPolicy;
use Anvildev\Multiplayer\Rooms\Rooms;
use Illuminate\Contracts\Cache\LockTimeoutException;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;

/**
 * Card lists in a live entry room: gives the user's provisional draft the room's card list.
 * See CardLists. A shared draft does not need it: all members share one owner.
 */
class CardsController
{
    public function adopt(Request $request, Rooms $rooms, CardLists $lists): JsonResponse
    {
        $user = RoomRequest::user();
        [, $kind, $entryId, $siteId] = RoomRequest::room($request);
        abort_if($kind !== Rooms::ENTRY, 422);

        $ids = $request->input('ids');
        abort_unless(is_array($ids) && array_is_list($ids) && count($ids) <= CardLists::MAX_CARDS, 422);
        abort_unless($request->integer('ownerId') > 0 && $request->integer('fieldId') > 0, 422);

        // The same rule as for joining the room. The page joined already: record nothing again.
        $entry = $rooms->editable($user, Rooms::ENTRY, $entryId, $siteId);
        abort_if($entry === null, 403);
        // A card list that is read-only for the user (FieldPolicy) does not change.
        abort_if(app(FieldPolicy::class)->protectsField($user, $entry, $request->integer('fieldId')), 403);

        try {
            $result = $lists->adopt($user, $entryId, $siteId, $request->integer('ownerId'), $request->integer('fieldId'), $ids);
        } catch (LockTimeoutException) {
            // Another request (an autosave) makes the user's provisional draft now. The page keeps its
            // list, and the room's next change asks again.
            abort(409);
        }
        abort_if($result === null, 403);

        return new JsonResponse($result);
    }

    /** After a save of the entry: the user's draft gets the entry's saved list. See CardLists::rebase(). */
    public function rebase(Request $request, Rooms $rooms, CardLists $lists): JsonResponse
    {
        $user = RoomRequest::user();
        [, $kind, $entryId, $siteId] = RoomRequest::room($request);
        abort_if($kind !== Rooms::ENTRY, 422);
        abort_unless($request->integer('ownerId') > 0 && $request->integer('fieldId') > 0, 422);
        // The cards that the save replaced (old ID => new ID, from the `saved` message): optional, and
        // without it the rebase deletes no card. The page's list before the save only orders the kept
        // cards: values that are not IDs (or a chip in a card) do not count.
        $replaced = self::idMap($request->input('replaced', []));
        abort_if($replaced === null, 422);
        $page = $request->input('ids', []);
        $page = is_array($page) ? array_values(array_filter(array_slice($page, 0, 2 * CardLists::MAX_CARDS), fn ($id) => is_int($id) && $id > 0)) : [];
        abort_if($rooms->editable($user, Rooms::ENTRY, $entryId, $siteId) === null, 403);

        $result = $lists->rebase($user, $entryId, $siteId, $request->integer('ownerId'), $request->integer('fieldId'), $replaced, $page);
        abort_if($result === null, 403);

        return new JsonResponse($result);
    }

    /**
     * A map of card IDs (old ID => new ID; JSON object keys are strings) with at most MAX_CARDS entries,
     * or null.
     *
     * @return array<int, int>|null
     */
    private static function idMap(mixed $input): ?array
    {
        if (! is_array($input) || count($input) > CardLists::MAX_CARDS) {
            return null;
        }
        $ids = [];
        foreach ($input as $key => $id) {
            if (! is_int($id) || $id <= 0 || ! ctype_digit((string) $key)) {
                return null;
            }
            $ids[(int) $key] = $id;
        }

        return $ids;
    }
}
