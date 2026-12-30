<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Rooms;

use CraftCms\Cms\Database\Table;
use CraftCms\Cms\Element\Drafts;
use CraftCms\Cms\Entry\Elements\Entry;
use CraftCms\Cms\Field\Addresses;
use CraftCms\Cms\Field\Matrix;
use CraftCms\Cms\Release\Releases;
use CraftCms\Cms\Support\Facades\Elements;
use CraftCms\Cms\User\Contracts\CraftUser;
use CraftCms\Cms\Workflow\Workflows;
use Illuminate\Contracts\Cache\LockTimeoutException;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Gate;

/**
 * Card lists (Matrix in cards view, Addresses) in a live entry room.
 *
 * In a live entry, each member edits a provisional draft of their own. Craft loads a card list from
 * the server for the list's owner, so a card that one member adds belongs only to that member's draft,
 * and the other members' lists cannot show it. This class gives a member's provisional draft the
 * room's card list: the same IDs in the same order.
 *
 * It changes the ownership rows as Craft's own nested element actions do (Elements::reorderNestedElements()
 * and NestedElementsController::destroy()): the same locks in the same order, `sortOrder` for a reorder,
 * and a card that leaves the list loses its ownership row, or is deleted when the draft is its primary
 * owner and the user may delete it.
 *
 * Each site of an entry has its own room. A Matrix field that does not propagate to all sites has
 * cards that exist only in some sites, and the owner's ownership rows hold the cards of all sites. So
 * this class reads and changes only the cards that exist in the room's site: the cards of other sites
 * keep their rows, sort orders and primary owner.
 */
class CardLists
{
    public const int MAX_CARDS = 1000;

    public function __construct(
        private Drafts $drafts,
        private Workflows $workflows,
        private Releases $releases,
    ) {}

    /**
     * Gives the user's provisional draft of a live entry the card list `$ids` of one field.
     *
     * @param  int  $ownerId  the owner on the user's page: the entry itself (the user has no
     *                        provisional draft yet) or the user's provisional draft of it
     * @param  int[]  $ids  the room's card IDs, in order
     * @return array{ownerId: int, created: bool, ids: int[]}|null null when the user may not change the list
     *
     * @throws LockTimeoutException when the user has no provisional draft yet and Craft's lock for it
     *                              stays busy: no draft is made, and the list does not change
     */
    public function adopt(CraftUser $user, int $entryId, int $siteId, int $ownerId, int $fieldId, array $ids): ?array
    {
        $userId = (int) $user->getCraftUserId();
        $canonical = Entry::find()->id($entryId)->siteId($siteId)->status(null)->one();

        if (! $canonical instanceof Entry || $canonical->getIsDraft() || $canonical->getIsRevision()) {
            return null;
        }

        $owner = $this->ownDraft($canonical, $userId, $siteId);
        $created = false;

        if ($ownerId === $canonical->id) {
            // No provisional draft yet: make one, as the user's first autosave would. Never change the
            // live entry itself: only "Save" may do that.
            if ($owner === null) {
                $gate = Gate::forUser($user);
                if (! $gate->allows('save', $canonical) || ! $gate->allows('createDrafts', $canonical)) {
                    return null;
                }
                [$owner, $created] = $this->ensureDraft($canonical, $userId, $siteId);
            }
        } elseif ($owner === null || $owner->id !== $ownerId) {
            // The owner must be the user's own provisional draft of this entry.
            return null;
        }

        if (! Gate::forUser($user)->allows('save', $owner)) {
            return null;
        }

        $table = $this->tableFor($owner, $fieldId);
        if ($table === null) {
            return null;
        }

        $ids = $this->roomCards($user, $canonical, $table, $fieldId, $siteId, $ids);
        $this->apply($user, $owner, $table, $fieldId, $ids);

        return ['ownerId' => (int) $owner->id, 'created' => $created, 'ids' => $ids];
    }

    /**
     * After a save of the entry: gives the user's provisional draft the entry's saved card list of one
     * field. Craft gives changed card copies and other members' new cards new IDs when it saves, so
     * the room's old IDs are wrong after it. Never makes a draft: without one, the user's page
     * already shows the entry's list.
     *
     * The save saw only the saver's draft. So the rebase deletes only the cards that the save replaced
     * ($replaced, from the `saved` message). The user's own cards that the save did not see (added or
     * changed after it read the drafts) stay (`kept`), see keep(). Without $replaced (the message was
     * too large to carry it), the rebase deletes no card: a card that should go away can stay, but no
     * work is lost.
     *
     * @param  array<int, int>  $replaced  the cards that the save replaced: old ID => new ID
     * @param  int[]  $page  the card list on the user's page before the save, for the order of the kept
     *                       cards; empty: the draft's list. IDs that are not cards of the field (a chip
     *                       in a card) do not count.
     * @return array{ownerId: int, created: bool, ids: int[], kept: int[], copies: array<int, int>}|null null when the user may not change the list;
     *                                                                                                   `copies`: kept changed copy => the card whose place it took
     */
    public function rebase(CraftUser $user, int $entryId, int $siteId, int $ownerId, int $fieldId, array $replaced = [], array $page = []): ?array
    {
        $canonical = Entry::find()->id($entryId)->siteId($siteId)->status(null)->one();

        if (! $canonical instanceof Entry || $canonical->getIsDraft() || $canonical->getIsRevision() || ! Gate::forUser($user)->allows('save', $canonical)) {
            return null;
        }

        $table = $this->tableFor($canonical, $fieldId);
        if ($table === null) {
            return null;
        }

        $ids = array_keys($this->sortOrders($canonical, $table, $fieldId));

        if ($ownerId === $canonical->id) {
            return ['ownerId' => (int) $canonical->id, 'created' => false, 'ids' => $ids, 'kept' => [], 'copies' => []];
        }

        $owner = $this->ownDraft($canonical, (int) $user->getCraftUserId(), $siteId);
        if ($owner === null || $owner->id !== $ownerId || ! Gate::forUser($user)->allows('save', $owner)) {
            return null;
        }

        $current = $this->sortOrders($owner, $table, $fieldId);
        // Only cards of this field count (also cards in the trash), and the cards that the save replaced
        // (Craft deleted them with the saver's draft).
        if ($page !== []) {
            $known = [...array_keys($replaced), ...DB::table($table)->whereIn('id', $page)->where('fieldId', $fieldId)->pluck('id')->map(fn ($id) => (int) $id)->all()];
            $page = array_values(array_filter($page, fn (int $id) => in_array($id, $known, true)));
        }
        [$ids, $kept, $copies] = $this->keep($owner, $table, $ids, $replaced, $page, array_keys($current));
        $this->apply($user, $owner, $table, $fieldId, $ids, $current);

        return ['ownerId' => (int) $owner->id, 'created' => false, 'ids' => $ids, 'kept' => $kept, 'copies' => $copies];
    }

    /**
     * Adds the owner's own cards that the save did not see to the saved list $saved: the cards that the
     * draft primarily owns and that are neither in the saved list nor replaced by the save. Cards of
     * other owners lose only their ownership row in apply(): their owner keeps them.
     *
     * - A changed copy of a saved card takes the place of that card.
     * - Another kept card goes after the card that was before it on the page ($page, else the draft's
     *   list), or after that card's new ID. A kept card at the top stays at the top. When the card
     *   before it is gone, the kept card goes at the end.
     *
     * @param  int[]  $saved
     * @param  array<int, int>  $replaced
     * @param  int[]  $page
     * @param  int[]  $current  the draft's list
     * @return array{0: int[], 1: int[], 2: array<int, int>} the new list, the kept cards, and the kept
     *                                                       changed copies (copy => the card it replaced)
     */
    private function keep(Entry $owner, string $table, array $saved, array $replaced, array $page, array $current): array
    {
        $candidates = array_diff($current, $saved, array_keys($replaced));
        if ($candidates === []) {
            return [$saved, [], []];
        }
        $own = DB::table("$table as e")
            ->join(Table::ELEMENTS.' as c', 'c.id', '=', 'e.id')
            ->whereIn('e.id', $candidates)
            ->where('e.primaryOwnerId', $owner->id)
            ->pluck('c.canonicalId', 'e.id')
            ->all();

        if ($own === []) {
            return [$saved, [], []];
        }

        $order = $page !== [] ? $page : $current;
        $ids = $saved;
        $copies = [];
        foreach ($order as $position => $id) {
            if (! array_key_exists($id, $own)) {
                continue;
            }
            // A changed copy of a saved card: in the place of that card.
            $canonical = (int) ($own[$id] ?? 0);
            if ($canonical > 0 && ! in_array($canonical, $current, true) && ($at = array_search($canonical, $ids, true)) !== false) {
                $ids[$at] = $id;
                $copies[$id] = $canonical;

                continue;
            }
            if ($position === 0) {
                array_unshift($ids, $id);

                continue;
            }
            $before = $order[$position - 1];
            $after = array_search($before, $ids, true);
            if ($after === false && isset($replaced[$before])) {
                $after = array_search($replaced[$before], $ids, true);
            }
            if ($after === false) {
                $ids[] = $id;
            } else {
                array_splice($ids, $after + 1, 0, [$id]);
            }
        }

        // Kept cards that the page did not show go at the end too.
        $ids = [...$ids, ...array_diff(array_keys($own), $ids)];

        return [$ids, array_values(array_intersect($ids, array_keys($own))), $copies];
    }

    /** The table of a card field's nested elements (it has their fieldId and primaryOwnerId), or null. */
    public static function tableOf(mixed $field): ?string
    {
        return match (true) {
            $field instanceof Matrix => Table::ENTRIES,
            $field instanceof Addresses => Table::ADDRESSES,
            default => null,
        };
    }

    /** The table of one field of the owner's layout, when it is a card field (tableOf()), or null. */
    private function tableFor(Entry $owner, int $fieldId): ?string
    {
        return self::tableOf($owner->getFieldLayout()?->getFieldById($fieldId));
    }

    /**
     * The user's provisional draft of an entry, made under Craft's own lock for it, so that an autosave
     * at the same moment does not make a second one. Never without the lock: when the lock stays
     * busy, this makes no draft, as Craft's own autosave does.
     *
     * @return array{0: Entry, 1: bool} the draft, and whether this call made it
     *
     * @throws LockTimeoutException when the lock stays busy for 5 seconds
     */
    private function ensureDraft(Entry $canonical, int $userId, int $siteId): array
    {
        // The same lock as ElementDraftsController::lockProvisionalDraft().
        $lock = Cache::lock("provisional-draft:{$canonical->id}:$userId", 15);
        $lock->block(5);

        try {
            $draft = $this->ownDraft($canonical, $userId, $siteId);
            if ($draft !== null) {
                return [$draft, false];
            }

            return [$this->drafts->createDraft($canonical, $userId, provisional: true), true];
        } finally {
            $lock->release();
        }
    }

    /** The user's provisional draft of an entry, or null. */
    private function ownDraft(Entry $canonical, int $userId, int $siteId): ?Entry
    {
        $draft = Entry::find()
            ->draftOf($canonical)
            ->provisionalDrafts(true)
            ->draftCreator($userId)
            ->siteId($siteId)
            ->status(null)
            ->one();

        return $draft instanceof Entry ? $draft : null;
    }

    /**
     * Keeps only the IDs that are cards of this field in this room: nested elements that the entry owns,
     * or a provisional draft of it that the user may view (their own, or another user's with Craft's
     * "view other users' drafts" permission). So a member can never pull a nested element of another
     * entry, of a shared draft, or of a draft they may not see, into the list (RoomOwners).
     *
     * @param  array<mixed>  $ids
     * @return int[]
     */
    private function roomCards(CraftUser $user, Entry $canonical, string $table, int $fieldId, int $siteId, array $ids): array
    {
        $ids = array_values(array_unique(array_filter(
            array_map(fn ($id) => is_numeric($id) ? (int) $id : 0, array_slice($ids, 0, self::MAX_CARDS)),
            fn (int $id) => $id > 0,
        )));

        if ($ids === []) {
            return [];
        }

        $rows = RoomOwners::rows((int) $canonical->id, $table)
            ->tap(fn ($query) => RoomOwners::inSite($query, $table, $siteId))
            ->whereIn('eo.elementId', $ids)
            ->where('e.fieldId', $fieldId)
            ->distinct()
            ->get(['eo.elementId', 'eo.ownerId', 'o.draftId']);

        $valid = RoomOwners::visibleTo($user, $rows, $siteId)
            ->pluck('elementId')
            ->map(fn ($id) => (int) $id)
            ->unique()
            ->all();

        return array_values(array_filter($ids, fn (int $id) => in_array($id, $valid, true)));
    }

    /**
     * Makes the owner's ownership rows of one field equal the list.
     *
     * Cards that leave the list and that the owner primarily owns are deleted with Craft's own delete,
     * outside the content-change lock (as NestedElementsController::destroy() does), and only when the
     * user may delete them; else they stay. The other changes run under the same locks as Craft's
     * reorder: the content-change lock of the owner's drafts, then the release lock of the owner.
     *
     * @param  int[]  $ids
     */
    private function apply(CraftUser $user, Entry $owner, string $table, int $fieldId, array $ids, ?array $current = null): void
    {
        $current ??= $this->sortOrders($owner, $table, $fieldId);
        $gone = array_diff(array_keys($current), $ids);

        $foreign = [];
        $gate = Gate::forUser($user);
        foreach ($gone as $id) {
            // Read just before the decision: a delete before it (a discard of another member's draft,
            // DraftCards) can change the card's primary owner.
            $primaryOwnerId = (int) DB::table($table)->where('id', $id)->value('primaryOwnerId');
            if ($primaryOwnerId !== (int) $owner->id) {
                $foreign[] = $id;

                continue;
            }
            $card = Elements::getElementById($id, null, $owner->siteId, ['status' => null]);
            if ($card !== null && $gate->allows('delete', $card)) {
                Elements::deleteElement($card);
            }
        }

        $this->workflows->withContentChangeLock($this->drafts->getDraftIdsForElement($owner), function () use ($owner, $table, $fieldId, $ids, $foreign): void {
            DB::transaction(function () use ($owner, $table, $fieldId, $ids, $foreign): void {
                $this->releases->lockElements($owner);
                // Read again under the lock: a card may have changed since the first read.
                $current = $this->sortOrders($owner, $table, $fieldId);
                $changed = false;

                if ($foreign !== []) {
                    $changed = DB::table(Table::ELEMENTS_OWNERS)->where('ownerId', $owner->id)->whereIn('elementId', $foreign)->delete() > 0;
                }

                $position = 0;
                foreach ($ids as $id) {
                    $position++;
                    if (! array_key_exists($id, $current)) {
                        DB::table(Table::ELEMENTS_OWNERS)->insert(['elementId' => $id, 'ownerId' => $owner->id, 'sortOrder' => $position]);
                        $changed = true;
                    } elseif ($current[$id] !== $position) {
                        DB::table(Table::ELEMENTS_OWNERS)->where('ownerId', $owner->id)->where('elementId', $id)->update(['sortOrder' => $position]);
                        $changed = true;
                    }
                }

                if ($changed) {
                    Elements::touchElementAndOwners($owner);
                }
            });
        });
    }

    /**
     * The owner's cards of one field in the owner's site (the room's site), without cards in the trash:
     * card ID => sort order, in order.
     *
     * Not a provisional draft of a card: Craft makes one when a user edits the card in a slideout or on
     * its own edit page, with an ownership row to the card's owner. It is one user's autosave, not a card.
     *
     * @return array<int, int>
     */
    private function sortOrders(Entry $owner, string $table, int $fieldId): array
    {
        return DB::table(Table::ELEMENTS_OWNERS.' as eo')
            ->join("$table as e", 'e.id', '=', 'eo.elementId')
            ->join(Table::ELEMENTS.' as c', fn ($join) => $join->on('c.id', '=', 'eo.elementId')->whereNull('c.dateDeleted'))
            ->leftJoin(Table::DRAFTS.' as cd', 'cd.id', '=', 'c.draftId')
            ->where(fn ($q) => $q->whereNull('cd.id')->orWhere('cd.provisional', false))
            ->where('eo.ownerId', $owner->id)
            ->where('e.fieldId', $fieldId)
            ->tap(fn ($query) => RoomOwners::inSite($query, $table, (int) $owner->siteId))
            ->orderBy('eo.sortOrder')
            ->orderBy('eo.elementId')
            ->pluck('eo.sortOrder', 'eo.elementId')
            ->mapWithKeys(fn ($sort, $id) => [(int) $id => (int) $sort])
            ->all();
    }
}
