<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Rooms;

use CraftCms\Cms\Database\Table;
use CraftCms\Cms\Element\Events\DraftApplying;
use CraftCms\Cms\Element\Events\ElementDeleting;
use CraftCms\Cms\Entry\Elements\Entry;
use Illuminate\Support\Facades\DB;

/**
 * Keeps the cards that other members still use when a member's provisional draft is deleted.
 *
 * In a live entry room, a card that member B adds belongs primarily to B's provisional draft, and the
 * other members' drafts own it too (CardLists). When B clicks "Discard changes", Craft deletes B's draft
 * and every nested element that it primarily owns, so the card would disappear from A's draft as well.
 * Before Craft deletes the draft, this listener makes another owner of such a card its primary owner:
 * a provisional draft of the same entry, or the entry itself.
 *
 * An applied draft is not changed: Craft moves its cards to the entry itself, and the others rebase.
 *
 * The plugin binds this class as a scoped instance (one for each request or queue job).
 */
class DraftCards
{
    /** @var array<int, true> Drafts that are being applied in this scope. */
    private array $applying = [];

    public function applying(DraftApplying $event): void
    {
        if ($event->draft?->id !== null) {
            $this->applying[(int) $event->draft->id] = true;
        }
    }

    public function deleting(ElementDeleting $event): void
    {
        $draft = $event->element;

        if (
            ! $draft instanceof Entry
            || ! $draft->getIsDraft()
            || ! $draft->isProvisionalDraft
            || isset($this->applying[(int) $draft->id])
            || $draft->getCanonicalId() === null
        ) {
            return;
        }

        $canonicalId = (int) $draft->getCanonicalId();

        foreach ([Table::ENTRIES, Table::ADDRESSES] as $table) {
            $cards = DB::table($table)->where('primaryOwnerId', $draft->id)->pluck('id')->map(fn ($id) => (int) $id)->all();
            if ($cards === []) {
                continue;
            }

            // Other owners of these cards in the same room: the entry, or its other provisional drafts.
            $owners = RoomOwners::rows($canonicalId, $table)
                ->whereIn('eo.elementId', $cards)
                ->where('eo.ownerId', '!=', $draft->id)
                ->orderBy('eo.ownerId')
                ->get(['eo.elementId', 'eo.ownerId']);

            // Each card's new primary owner: its first other owner. One update for each new owner.
            $moves = [];
            foreach ($owners->groupBy('elementId') as $cardId => $rows) {
                $moves[(int) $rows->first()->ownerId][] = (int) $cardId;
            }
            foreach ($moves as $ownerId => $ids) {
                DB::table($table)->whereIn('id', $ids)->update(['primaryOwnerId' => $ownerId]);
            }
        }
    }
}
