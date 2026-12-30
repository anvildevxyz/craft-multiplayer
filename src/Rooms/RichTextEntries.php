<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Rooms;

use Anvildev\Multiplayer\Multiplayer;
use CraftCms\Cms\Database\Table;
use CraftCms\Cms\Element\Events\ElementSaving;
use CraftCms\Cms\Entry\Elements\Entry;
use CraftCms\Cms\User\Contracts\CraftUser;
use Illuminate\Support\Facades\DB;

/**
 * Nested entries inside CKEditor fields in a live entry room.
 *
 * In a live entry, each member autosaves into a provisional draft of their own. A nested entry that A adds
 * in a CKEditor field belongs to A's draft. The room gives every member the same HTML, with A's entry ID.
 * When B's draft saves that HTML, Craft's CKEditor field finds an entry that B's draft does not own, copies
 * it into B's draft and changes the ID in the HTML (Field::duplicateForeignEntries()). Every member's
 * next autosave would copy it again.
 *
 * So, before a member's provisional draft saves, this class gives the draft an ownership row for each
 * nested entry in its CKEditor HTML that another provisional draft of the same entry owns: the same
 * entry, not a copy, as CardLists does for card lists. Craft's own save then sees the entry as the
 * draft's own. "Save" of any member applies their draft: the entry moves to the live entry, and the
 * other drafts keep their rows to it.
 *
 * A nested entry on its own edit page is the live entry of its room: the same rules, with the provisional
 * drafts of the nested entry.
 */
class RichTextEntries
{
    use RoomReads;

    public function __construct(private Memberships $memberships, private ActiveRooms $active) {}

    public function saving(ElementSaving $event): void
    {
        $draft = $event->element;
        if (
            $event->isNew
            || ! $draft instanceof Entry
            || ! $draft->isProvisionalDraft
            || ! class_exists(\CraftCms\Ckeditor\Field::class)
            || ! Multiplayer::settings()->allowsRoomKind(Rooms::ENTRY)
        ) {
            return;
        }

        $canonicalId = (int) $draft->getCanonicalId();
        // A nested entry on its own edit page is a live entry too: its room has the nested mark.
        $hadRoom = Rooms::isNested($draft) ? $this->nestedHadRoom($canonicalId) : $this->hadRoom($canonicalId);
        // Only a member of the live entry's room: their HTML comes from the room.
        $user = $hadRoom ? $this->member(Rooms::name(Rooms::ENTRY, $canonicalId, (int) $draft->siteId)) : null;
        if ($user === null) {
            return;
        }

        foreach ($draft->getFieldLayout()?->getCustomFields() ?? [] as $field) {
            if ($field instanceof \CraftCms\Ckeditor\Field && $draft->isFieldDirty($field->handle)) {
                $this->adopt($user, $draft, $canonicalId, (int) $field->id, $this->entryIds($draft->getFieldValue($field->handle)));
            }
        }
    }

    /**
     * The nested entry IDs in a CKEditor value: its `<craft-entry>` tags, parsed as the field itself does.
     * (Casting the value to a string renders the entries, so their tags are gone.)
     *
     * @return int[]
     */
    private function entryIds(mixed $value): array
    {
        if (! $value instanceof \CraftCms\Ckeditor\Data\FieldData) {
            return [];
        }

        return $value->getChunks(false)
            ->filter(fn ($chunk) => $chunk instanceof \CraftCms\Ckeditor\Data\Entry)
            ->map(fn ($chunk) => $chunk->entryId)
            ->unique()
            ->values()
            ->all();
    }

    /**
     * Gives the draft a row for each of the entries that a sibling provisional draft owns through the field,
     * when the user may view that draft (their own, or another user's with Craft's "view other users'
     * drafts" permission), with the same rules as CardLists (RoomOwners). So a member can never take an
     * entry of the unsaved draft of a user who is not in the room and whose drafts they may not see, or
     * an entry in the trash.
     *
     * @param  int[]  $ids
     */
    private function adopt(CraftUser $user, Entry $draft, int $canonicalId, int $fieldId, array $ids): void
    {
        if ($ids === []) {
            return;
        }

        $owned = DB::table(Table::ELEMENTS_OWNERS)
            ->whereIn('ownerId', [$draft->id, $canonicalId])
            ->whereIn('elementId', $ids)
            ->pluck('elementId')
            ->map(fn ($id) => (int) $id)
            ->all();
        $foreign = array_values(array_diff($ids, $owned));
        if ($foreign === []) {
            return;
        }

        $siblings = RoomOwners::rows($canonicalId, Table::ENTRIES)
            ->whereIn('eo.elementId', $foreign)
            ->where('e.fieldId', $fieldId)
            ->whereNotNull('o.draftId')
            ->distinct()
            ->get(['eo.elementId', 'eo.ownerId', 'o.draftId']);
        $ids = RoomOwners::visibleTo($user, $siblings, (int) $draft->siteId)->pluck('elementId')->map(fn ($id) => (int) $id)->unique()->values()->all();
        if ($ids === []) {
            return;
        }

        $sortOrder = (int) DB::table(Table::ELEMENTS_OWNERS)->where('ownerId', $draft->id)->max('sortOrder');
        DB::table(Table::ELEMENTS_OWNERS)->insertOrIgnore(array_map(
            fn (int $i, int $id) => ['elementId' => $id, 'ownerId' => $draft->id, 'sortOrder' => $sortOrder + $i + 1],
            array_keys($ids),
            $ids,
        ));
    }
}
