<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Rooms;

use CraftCms\Cms\Database\Table;
use CraftCms\Cms\Entry\Elements\Entry;
use CraftCms\Cms\User\Contracts\CraftUser;
use Illuminate\Database\Query\Builder;
use Illuminate\Support\Collection;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Gate;

/**
 * The owners of nested elements in a live entry's room: the entry itself and its provisional drafts.
 *
 * In a live entry room, each member edits a provisional draft of their own, and the drafts share the
 * nested elements of the room (cards: CardLists, DraftCards; nested entries in CKEditor fields:
 * RichTextEntries). These classes read the same ownership rows with the same rules:
 *
 * - The owner is the entry itself (not a draft or a revision) or a provisional draft of it. Never a
 *   shared draft, a revision or a nested element of another entry.
 * - Neither the nested element nor its owner is in the trash. Craft keeps the ownership rows of an
 *   element in the trash, so that it can be restored.
 * - A member may use the nested elements of another member's draft only when they may view that draft
 *   (their own, or another user's with Craft's "view other users' drafts" permission): visibleTo().
 */
final class RoomOwners
{
    /**
     * The ownership rows (`eo`) of nested elements in a table (`e`: entries or addresses) whose owner
     * (`o`, with its draft `d`) is in the live entry's room. The caller adds its own conditions and
     * columns, for example `eo.elementId`, `eo.ownerId` and `o.draftId`.
     */
    public static function rows(int $canonicalId, string $table): Builder
    {
        return DB::table(Table::ELEMENTS_OWNERS.' as eo')
            ->join("$table as e", 'e.id', '=', 'eo.elementId')
            ->join(Table::ELEMENTS.' as c', fn ($join) => $join->on('c.id', '=', 'eo.elementId')->whereNull('c.dateDeleted'))
            ->join(Table::ELEMENTS.' as o', fn ($join) => $join->on('o.id', '=', 'eo.ownerId')->whereNull('o.dateDeleted'))
            ->leftJoin(Table::DRAFTS.' as d', 'd.id', '=', 'o.draftId')
            ->whereNull('o.revisionId')
            ->where(fn ($q) => $q
                ->where(fn ($q) => $q->where('o.id', $canonicalId)->whereNull('o.draftId'))
                ->orWhere(fn ($q) => $q->where('o.canonicalId', $canonicalId)->where('d.provisional', true)));
    }

    /**
     * Keeps only the nested elements (`eo.elementId`) that exist in a site. A field that does not
     * propagate to all sites has nested elements of other sites on the same owner. Addresses are not
     * localized: Craft stores them for the primary site only and shows them on every site.
     */
    public static function inSite(Builder $query, string $table, int $siteId): Builder
    {
        return $table === Table::ADDRESSES
            ? $query
            : $query->join(Table::ELEMENTS_SITES.' as es', fn ($join) => $join->on('es.elementId', '=', 'eo.elementId')->where('es.siteId', '=', $siteId));
    }

    /**
     * Keeps the rows whose owner the user may view: the entry itself, or a draft that the user may view.
     *
     * @param  Collection<int, object{ownerId: int|string, draftId: int|string|null}>  $rows
     * @return Collection<int, object>
     */
    public static function visibleTo(CraftUser $user, Collection $rows, int $siteId): Collection
    {
        $drafts = $rows->whereNotNull('draftId')->pluck('ownerId')->map(fn ($id) => (int) $id)->unique()->values()->all();
        $visible = [];
        if ($drafts !== []) {
            $gate = Gate::forUser($user);
            foreach (Entry::find()->id($drafts)->drafts(true)->provisionalDrafts(true)->siteId($siteId)->status(null)->all() as $draft) {
                if ($gate->allows('view', $draft)) {
                    $visible[(int) $draft->id] = true;
                }
            }
        }

        return $rows->filter(fn ($row) => $row->draftId === null || isset($visible[(int) $row->ownerId]))->values();
    }
}
