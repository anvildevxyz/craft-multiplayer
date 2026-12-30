<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Rooms;

use Anvildev\Multiplayer\Multiplayer;
use CraftCms\Cms\Database\Table;
use CraftCms\Cms\Element\Events\DraftApplied;
use CraftCms\Cms\Element\Events\DraftApplying;
use CraftCms\Cms\Element\Events\ElementDeleted;
use CraftCms\Cms\Element\Events\NestedElementsDuplicated;
use CraftCms\Cms\Http\Controllers\Elements\ElementDraftsController;
use CraftCms\Cms\Http\Controllers\Elements\SaveElementController;
use CraftCms\Cms\Http\Controllers\Users\SaveUserController;
use CraftCms\Cms\Element\Events\ElementSaved;
use CraftCms\Cms\Element\Events\ElementSaving;
use CraftCms\Cms\Asset\Elements\Asset;
use CraftCms\Cms\Element\Contracts\ElementInterface;
use CraftCms\Cms\Entry\Elements\Entry;
use CraftCms\Cms\User\Elements\User;
use Illuminate\Support\Facades\DB;

use function Illuminate\Support\defer;

/**
 * Tells a room when its document was saved, so that the members start again from the saved state.
 *
 * - A member of a live entry's room saves the entry from their page in the room (they apply their own
 *   provisional draft, and the request has the room's header): the room gets `saved`. Craft gives
 *   changed card copies and other members' new cards new IDs then, so the members reset their card
 *   lists to the entry's saved lists.
 * - A shared draft is applied: the draft's room of each site gets `applied`.
 * - Any other save changes the room's element: the room gets `outside`, with the paths of the changed
 *   values (see changedOutside()).
 *
 * A nested entry on its own edit page has a room with the same rules: its members apply their own
 * provisional drafts of the nested entry. A save of the owner's page does not store that room's state,
 * so a nested entry that it changes sends `outside` to the nested entry's room (see skips()).
 *
 * The message goes out after the database commit (a member that loads the entry then sees the new
 * state) and after the response: a slow or unreachable broadcaster never makes a save slower. A cache
 * store that fails never fails a save (RoomReads).
 *
 * The plugin binds this class as a scoped instance: one for each request, queue job or Octane request.
 */
class SaveListener
{
    use RoomReads;

    /**
     * The attributes of the native fields of the element forms that Craft reports as changed, with the
     * form path when it is not the attribute's name. Not `typeId`: another entry type is another form.
     * Not `alt`: Craft does not track an asset's attributes (see saving()).
     */
    private const array NATIVE = [
        'title' => null, 'slug' => null, 'postDate' => null, 'expiryDate' => null, 'authorIds' => null, 'enabled' => null,
        'username' => null, 'fullName' => null, 'email' => null, 'affiliatedSiteId' => null, 'photoId' => 'photo',
    ];

    /** The request header of a page in a room on its own save: the room's name (fromRoom()). */
    public const string ROOM_HEADER = 'X-Multiplayer-Room';

    /** @var array<string, true> The rooms and message types sent in this scope (not `outside`). */
    private array $sent = [];

    /** @var array<string, array<string, mixed>> For each room: the `outside` message that goes out after the response. */
    private array $outside = [];

    /** @var array<int, array<int, int>> For each live entry: the new IDs of its CKEditor nested entries (old ID => new ID). */
    private array $entryIds = [];

    /** @var array<int, array<int, array<int, int>>> For each live entry and card field: the cards that the save replaced (old ID => new ID). */
    private array $cardIds = [];

    /** @var array<string, ?string> For each asset and site that is saved now ("id:siteId"): its stored alt text. */
    private array $alts = [];

    /**
     * @var array<string, array{0: array<string, string>, 1: array<string, string>}> For each nested element with a
     *                                                                               room that is saved now ("id:siteId"): the stored values of its dirty attributes and fields.
     */
    private array $before = [];

    /** @var array<int, int> The nested entries with a room that a save replaced: the entry => the entry that has its content now. */
    private array $successors = [];

    /** @var array<int, true> The live entries whose own provisional draft the signed-in user applies now. */
    private array $ownApply = [];

    /** @var array<int, list<string>> For each shared draft that is applied now (its element ID): its rooms, one for each site. */
    private array $draftRooms = [];

    public function __construct(private RoomMessages $messages, private Memberships $memberships, private ActiveRooms $active) {}

    /**
     * The room's state lives in the members' browsers, and their next autosave stores it. So a save
     * that does not store the room's state would be overwritten without a notice: a console
     * command, the API, GraphQL, an import, a user who edits alone (no co-edit permission, or
     * co-editing turned off), or "Apply draft" of a shared draft. The room gets `outside` with the paths
     * of the changed values; one member then loads the stored values of these paths into the room
     * (rooms/stored).
     *
     * Resaves are left out (see skips()): a `resave … --set` during a live session is not detected.
     *
     * Only elements that had a room recently are checked (ActiveRooms: one cache read).
     *
     * A nested entry with a room: Craft saves it with its owner. A save of the owner that changes it (a
     * "Save" of the owner's page, a slideout of another page) is an outside change for its room. A save
     * of the owner can also save each nested entry of a field with no changed value: that save sends
     * nothing. Craft marks each field that a form posts as changed, so the listener compares with the
     * stored values (saving(), changed()): the message names only the fields with a new value.
     */
    public function changedOutside(ElementSaved $event): void
    {
        $element = $event->element;
        if ($this->skips($event) || ($element->propagating ?? false)) {
            return;
        }

        $room = Rooms::roomOfElement($element);
        // Not a shared draft while Craft applies it: its rooms get `applied`.
        if ($room === null || isset($this->draftRooms[(int) $element->id]) || ! $this->hadOwnRoom($element) || $this->storesRoom($element, $room)) {
            return;
        }

        [$attributes, $fields] = $this->changed($element);
        $paths = $this->changedPaths($element, $attributes, $fields);
        if ($paths === [] && $attributes === [] && Rooms::isNested($element)) {
            return;
        }

        $message = ['t' => 'outside', 'paths' => $paths] + $this->by();
        DB::afterCommit(fn () => $this->outside($room, $message));
    }

    /**
     * Before the save of an asset that had a room recently: reads the stored alt text. Craft reports
     * no changed attributes of an asset, so changedPaths() compares.
     *
     * Before the save of a nested element with a room of its own: reads the stored values of its dirty
     * attributes and fields (one element query), for changed().
     */
    public function saving(ElementSaving $event): void
    {
        $asset = $event->element;
        if ($event->isNew || ! $asset->id || $asset->resaving) {
            return;
        }
        if (Rooms::isNested($asset) && $this->nestedHadRoom((int) $asset->id)) {
            $this->before["$asset->id:$asset->siteId"] = self::stored($asset);

            return;
        }
        if (! $asset instanceof Asset || ! $this->hadRoom((int) $asset->id)) {
            return;
        }
        $this->alts["$asset->id:$asset->siteId"] = DB::table(Table::ASSETS_SITES)->where('assetId', $asset->id)->where('siteId', $asset->siteId)->value('alt');
    }

    /**
     * The saves that no room hears about: a new element, a resave (Craft marks every field of it as
     * changed, and most resaves change no value), a revision, and a nested element (a Matrix entry)
     * without a room of its own: the message of its owner's room does not name the values inside it.
     *
     * A save of an entry saves its Matrix blocks too, so this check runs for each of them. It reads the
     * nested marks: one cache read for all nested elements of a save, and no database query
     * (ActiveRooms::hasNested()). The copy of a nested entry in a draft of its owner has no mark.
     */
    private function skips(ElementSaved $event): bool
    {
        $element = $event->element;

        return $event->isNew || $element->resaving || $element->getIsRevision()
            || (Rooms::isNested($element) && ! $this->nestedHadRoom((int) $element->id));
    }

    /**
     * True when the room of this element had a join recently: the element's root has a mark, or, for a
     * nested element, the element itself (the nested entry, or its shared draft).
     */
    private function hadOwnRoom(ElementInterface $element): bool
    {
        return Rooms::isNested($element)
            ? $this->nestedHadRoom((int) $element->id)
            : $this->hadRoom((int) ($element->getCanonicalId() ?? $element->id));
    }

    /**
     * True when the save stores the room's state: a member saves from their page in the room. The
     * member must be in the room now (RoomReads::inRoom()): a past member has no page with the room's
     * state, so their save is an outside change. In a live entry, only "Save" stores the state: it
     * applies the member's own provisional draft (applying()). A save of the entry from another place
     * (another user's draft, a shared draft) does not, also when a member makes it.
     *
     * A save of the room's canonical element (a live entry, an asset, a user) must also come from the
     * page in the room (fromRoom()): a member's slideout on another page sends the same save, without
     * the room's state. A shared draft has no such check: its members' autosaves store the room's state.
     */
    private function storesRoom(ElementInterface $element, string $room): bool
    {
        if ($element->getIsDraft()) {
            return $this->inRoom($room);
        }

        return (! $element instanceof Entry || isset($this->ownApply[(int) $element->id])) && $this->fromRoom($room) && $this->inRoom($room);
    }

    /**
     * True when the request comes from a page in this room. The page script adds the header ROOM_HEADER
     * with its room's name to the page's own save request, and never to the save of a slideout
     * (save-mark.js). A console command or a queue job has no request, so no header.
     *
     * The header gives no access: Craft checks the save as always. It only selects `saved` or `outside`
     * for a save of a user who is in the room now, so a false header gains nothing.
     */
    private function fromRoom(string $room): bool
    {
        return request()->header(self::ROOM_HEADER) === $room;
    }

    /**
     * The form paths of the values that the save changed: a native field (['title'], ['slug'],
     * ['postDate'], see NATIVE), the status (['enabled'], and ['enabledForSite', site ID] in the form of
     * an element with more than one site), an asset's alt text (['alt']), and ['fields', handle]. A
     * form does not have each of these paths: rooms/stored gives only the values that the form has.
     *
     * @return list<list<string>>
     */
    private function changedPaths(ElementInterface $element, ?array $dirty = null, ?array $fields = null): array
    {
        $paths = [];
        $dirty ??= $element->getDirtyAttributes();
        foreach (array_intersect(array_keys(self::NATIVE), $dirty) as $attribute) {
            $paths[] = [self::NATIVE[$attribute] ?? $attribute];
        }
        if (in_array('enabledForSite', $dirty, true)) {
            // The switch of all sites shows the new state of this site too.
            array_push($paths, ['enabledForSite', (string) $element->siteId], ...(in_array('enabled', $dirty, true) ? [] : [['enabled']]));
        }
        $key = "$element->id:$element->siteId";
        if ($element instanceof Asset && array_key_exists($key, $this->alts)) {
            if ((string) $this->alts[$key] !== (string) $element->alt) {
                $paths[] = ['alt'];
            }
            unset($this->alts[$key]);
        }
        foreach ($fields ?? $element->getDirtyFields() as $handle) {
            $paths[] = ['fields', $handle];
        }

        return $paths;
    }

    /**
     * The attributes and the fields that the save changed. Craft marks each value that a form posts as
     * dirty, also with its old value. For an element with stored values from saving() (a nested element
     * with a room), only the values that are not the stored ones count. A value that the listener
     * cannot compare counts as changed.
     *
     * @return array{0: list<string>, 1: list<string>}
     */
    private function changed(ElementInterface $element): array
    {
        $attributes = $element->getDirtyAttributes();
        $fields = $element->getDirtyFields();
        $before = $this->before["$element->id:$element->siteId"] ?? null;
        if ($before === null) {
            return [$attributes, $fields];
        }

        return [
            array_values(array_filter($attributes, fn (string $name) => ($before[0][$name] ?? null) !== self::attributePrint($element, $name))),
            array_values(array_filter($fields, fn (string $handle) => ($before[1][$handle] ?? null) !== self::fieldPrint($element, $handle))),
        ];
    }

    /**
     * The stored values of the dirty attributes and fields of an element that is saved now, as prints
     * (attributePrint(), fieldPrint()). Empty when the stored element is not found: each value then counts
     * as changed.
     *
     * @return array{0: array<string, string>, 1: array<string, string>}
     */
    private static function stored(ElementInterface $element): array
    {
        try {
            $query = $element::find()->siteId($element->siteId)->status(null);
            $stored = ($element->getIsDraft() ? $query->draftId($element->draftId) : $query->id($element->id))->one();
        } catch (\Throwable $e) {
            report($e);
            $stored = null;
        }
        if (! $stored instanceof ElementInterface) {
            return [[], []];
        }
        $attributes = $fields = [];
        foreach ($element->getDirtyAttributes() as $name) {
            $attributes[$name] = self::attributePrint($stored, $name);
        }
        foreach ($element->getDirtyFields() as $handle) {
            $fields[$handle] = self::fieldPrint($stored, $handle);
        }

        return [$attributes, $fields];
    }

    /** A text that is the same for two equal values of an attribute. Never the same for a value that has no such text. */
    private static function attributePrint(ElementInterface $element, string $name): string
    {
        try {
            $value = $element->$name;

            return (string) json_encode($value instanceof \DateTimeInterface ? $value->getTimestamp() : $value, JSON_THROW_ON_ERROR);
        } catch (\Throwable) {
            return uniqid('', true);
        }
    }

    /** As attributePrint(), for the serialized value of a custom field. */
    private static function fieldPrint(ElementInterface $element, string $handle): string
    {
        try {
            $field = $element->getFieldLayout()?->getFieldByHandle($handle);

            return $field === null ? uniqid('', true) : (string) json_encode($field->serializeValue($element->getFieldValue($handle), $element), JSON_THROW_ON_ERROR);
        } catch (\Throwable) {
            return uniqid('', true);
        }
    }

    /**
     * A member saves a canonical element with a room: a live entry, an asset or a user. In a room without
     * drafts, the members learn that their changes are stored.
     *
     * Only a save that stores the room's state sends `saved` (storesRoom()): the members then rebase
     * their card lists on the saved entry, and a rebase deletes the cards that the save replaced. Each
     * other save gets only `outside` (changedOutside()). A save that Craft propagates to another site
     * sends `saved` with `otherSite`, whoever saves: the members of that site's room keep their cards
     * and get a notice.
     */
    public function saved(ElementSaved $event): void
    {
        $element = $event->element;
        $kind = Rooms::kindOf($element);

        if (
            $kind === null
            || $this->skips($event)
            || $element->getIsDraft()
            || ! Multiplayer::settings()->allowsRoomKind($kind->name)
            // In a room without drafts (an asset, a user), only a save by the element's own form
            // stores the members' changes.
            || (! $kind->hasDrafts() && ! $this->isFormSave($element))
        ) {
            return;
        }

        $room = Rooms::roomOf($kind, $element);
        if (! $this->hadOwnRoom($element) || (! ($element->propagating ?? false) && ! $this->storesRoom($element, $room))) {
            return;
        }

        // A copy of a nested element for another site, with no new value: a save of its owner made it.
        if (($element->propagating ?? false) && Rooms::isNested($element) && $this->changed($element) === [[], []]) {
            return;
        }

        // A save on one site also saves the element's other sites (propagation). Their rooms hear about
        // it too: fields that are not translatable are shared by all sites, so their values changed there.
        $message = ['t' => 'saved'] + (($element->propagating ?? false) ? ['otherSite' => true] : []) + $this->by();
        $this->afterCommit($room, $message, (int) $element->id);
    }

    /**
     * True for a save by the element's own form: only that one stores the members' changes. Craft also
     * saves assets and users elsewhere (a new photo, a replaced or edited file, a resave in a queue job),
     * and then the room's unsaved changes are not stored.
     */
    private function isFormSave(ElementInterface $element): bool
    {
        [$action, $param] = $element instanceof User
            ? [SaveUserController::class, 'userId']
            : [SaveElementController::class.'@store', 'elementId'];
        $request = request();

        return $request->route()?->getActionName() === $action && (int) $request->input($param) === (int) $element->id;
    }

    /**
     * "Discard changes" in a live entry deletes the user's provisional draft. Their page then loads the
     * saved values, and its bindings send them to the room like any edit: the room goes back to the
     * saved entry for everyone. This message only tells the other members who did it.
     *
     * Only the discard action counts: Craft also deletes a provisional draft when it applies it (a save).
     *
     * A nested entry with a room of its own, or its shared draft, is deleted (also with its owner): the
     * room's element is gone, so the join rule refuses every member, and the room gets `revoked` for each
     * of them (AccessWatcher::elementGone()). Not a shared draft that Craft applies: its rooms get
     * `applied`. Not a nested entry that a save replaced: see gone().
     */
    public function deleted(ElementDeleted $event): void
    {
        $draft = $event->element;
        if (! $draft instanceof Entry) {
            return;
        }
        $nested = Rooms::isNested($draft);
        if (! $draft->isProvisionalDraft) {
            if ($nested && ! $draft->getIsRevision() && ! isset($this->draftRooms[(int) $draft->id]) && $this->nestedHadRoom((int) $draft->id)) {
                $this->gone($draft);
            }

            return;
        }
        if (
            ! Multiplayer::settings()->allowsRoomKind(Rooms::ENTRY)
            || request()->route()?->getActionName() !== ElementDraftsController::class.'@destroy'
        ) {
            return;
        }

        $rootId = (int) $draft->getCanonicalId();
        if ($nested ? $this->nestedHadRoom($rootId) : $this->hadRoom($rootId)) {
            $this->afterCommit(Rooms::name(Rooms::ENTRY, $rootId, (int) $draft->siteId), ['t' => 'discarded'] + $this->by());
        }
    }

    /**
     * A draft is applied to its live entry: Craft copies the draft's own nested entries into the live
     * entry and deletes the originals with the draft.
     *
     * - CKEditor field: the other members' rooms still have the old IDs in their `<craft-entry>` tags,
     *   and their next autosave would store tags of entries that do not exist any more. So the `saved`
     *   message carries the new IDs (`ids`), and each member's page changes the tags (cp.js remapEntries()).
     * - Card list (Matrix, Addresses): the `saved` message carries the cards that the save replaced, for
     *   each field (`cards`). A member's rebase deletes only those cards (CardLists::rebase()).
     *
     * A card or nested entry that keeps its ID is not in the maps.
     */
    public function nestedDuplicated(NestedElementsDuplicated $event): void
    {
        $field = $event->manager->field;
        $rich = class_exists(\CraftCms\Ckeditor\Field::class) && $field instanceof \CraftCms\Ckeditor\Field;
        if (
            ! ($rich || CardLists::tableOf($field) !== null)
            || ! $event->source->getIsDraft()
            || $event->target->getIsDraft()
            || (int) $event->source->getCanonicalId() !== (int) $event->target->id
        ) {
            return;
        }

        $rootId = (int) $event->target->id;
        $this->replaced(array_filter($event->newElementIds, fn (mixed $new, mixed $old) => (int) $old !== (int) $new, ARRAY_FILTER_USE_BOTH));
        foreach ($event->newElementIds as $old => $new) {
            if ((int) $old === (int) $new) {
                continue;
            }
            if ($rich) {
                $this->entryIds[$rootId][(int) $old] = (int) $new;
            } else {
                $this->cardIds[$rootId][(int) $field->id][(int) $old] = (int) $new;
            }
        }
    }

    /**
     * Records the nested entries with a room of their own that a save replaces: a copy with a new ID
     * ($ids: copy => new ID) whose canonical entry has a nested mark. One query, and none when no nested
     * entry had a room. Craft then deletes the canonical entry (see gone()).
     *
     * @param  array<int|string, int|string>  $ids
     */
    private function replaced(array $ids): void
    {
        try {
            $marked = $ids === [] ? [] : $this->active->nestedIds();
        } catch (\Throwable $e) {
            report($e);
            $marked = [];
        }
        if ($marked === []) {
            return;
        }
        $canonicals = DB::table(Table::ELEMENTS)->whereIn('id', array_keys($ids))->whereIn('canonicalId', $marked)->pluck('canonicalId', 'id');
        foreach ($canonicals as $copy => $canonical) {
            // The copy that keeps the canonical entry's ID did not replace it.
            if ((int) $ids[$copy] !== (int) $canonical) {
                $this->successors[(int) $canonical] = (int) $ids[$copy];
            }
        }
    }

    /**
     * Craft starts to apply a draft. The listener reads here what it cannot read after the apply:
     *
     * - A provisional draft that its creator applies ("Save" in a live entry): the saves of the entry
     *   until applied() store the room's state when the request comes from the page in the room
     *   (storesRoom()).
     * - A shared draft: its rooms, one for each of its sites. After the apply, the draft's rows are
     *   deleted, and a draft that was never published ("Create entry") has no draft ID any more.
     */
    public function applying(DraftApplying $event): void
    {
        $draft = $event->draft;
        if (! $draft instanceof Entry || ! $draft->draftId) {
            return;
        }

        $rootId = (int) $event->canonical->id;
        if ($draft->isProvisionalDraft) {
            if ($event->creatorId !== null && (int) Rooms::signedIn()?->getCraftUserId() === (int) $event->creatorId) {
                $this->ownApply[$rootId] = true;
            }

            return;
        }

        if (Multiplayer::settings()->allowsRoomKind(Rooms::DRAFT) && $this->hadOwnRoom($draft)) {
            $this->draftRooms[(int) $draft->id] = DB::table(Table::ELEMENTS_SITES)->where('elementId', $draft->id)->pluck('siteId')
                ->map(fn (mixed $siteId) => Rooms::name(Rooms::DRAFT, (int) $draft->draftId, (int) $siteId))->all();
        }
    }

    /** The draft is applied: each room of a shared draft gets `applied`, with the URL of the entry in its site. */
    public function applied(DraftApplied $event): void
    {
        $canonical = $event->canonical;
        unset($this->ownApply[(int) $canonical->id]);

        $draftId = (int) $event->draft?->id;
        foreach ($this->draftRooms[$draftId] ?? [] as $room) {
            $siteId = Rooms::parse($room)[2];
            $entry = $siteId === (int) $canonical->siteId ? $canonical : tap(clone $canonical, fn (ElementInterface $copy) => $copy->siteId = $siteId);
            $this->afterCommit($room, ['t' => 'applied', 'url' => $entry->getCpEditUrl()] + $this->by());
        }
        unset($this->draftRooms[$draftId]);
    }

    /**
     * A nested entry with a room of its own was deleted. The decision waits for the commit: only then
     * does the listener know if a save replaced the entry.
     *
     * - A "Save" of the owner's page can replace a nested entry: the saver's draft has another member's
     *   changed copy of it, and Craft gives that copy a new ID in the owner and deletes the nested entry
     *   (nestedDuplicated()). The entry's content lives on with the new ID, so each of its rooms gets
     *   `applied` with `replaced` and the edit URL of the new entry: the page stops live editing and links
     *   to it.
     * - Each other delete: the room's element is gone, and every member gets `revoked`.
     */
    private function gone(Entry $nested): void
    {
        $id = (int) $nested->id;
        $by = $this->by();
        DB::afterCommit(function () use ($nested, $id, $by): void {
            $successor = $nested->getIsDraft() ? null : $this->successors[$id] ?? null;
            if ($successor === null) {
                app(AccessWatcher::class)->elementGone($nested);

                return;
            }
            $key = "replaced:$id";
            if (isset($this->sent[$key])) {
                return;
            }
            $this->sent[$key] = true;
            $this->dispatch(function () use ($id, $successor, $by): void {
                foreach (app(RecentJoins::class)->rooms() as $room) {
                    $parts = Rooms::parse($room);
                    if ($parts === null || $parts[0] !== Rooms::ENTRY || $parts[1] !== $id) {
                        continue;
                    }
                    $entry = Entry::find()->id($successor)->siteId($parts[2])->status(null)->one();
                    if ($entry !== null) {
                        $this->messages->send($room, ['t' => 'applied', 'replaced' => true, 'url' => $entry->getCpEditUrl()] + $by);
                    }
                }
            });
        });
    }

    /** @return array{by?: array{id: int, name: string}} */
    private function by(): array
    {
        $user = Rooms::signedIn();

        return $user !== null ? ['by' => Rooms::member($user)] : [];
    }

    /**
     * Sends the message after the commit. The callers send only for an element that had a room recently
     * (ActiveRooms: one cache read): else a propagated save of an entry on N sites, an import or a
     * queue job would send one for each site.
     *
     * A message counts only when its transaction commits: a rolled-back save sends nothing and blocks
     * nothing. `saved`, `applied` and `discarded` go out once for each room and scope: a save can
     * save the entry more than once. (`outside` does not come here: see outside().)
     *
     * @param  array<string, mixed>  $message
     * @param  int|null  $rootId  the live entry whose new nested entry IDs a `saved` message carries
     */
    private function afterCommit(string $room, array $message, ?int $rootId = null): void
    {
        DB::afterCommit(function () use ($room, $message, $rootId): void {
            $key = $room.':'.$message['t'];
            if (isset($this->sent[$key])) {
                return;
            }
            $this->sent[$key] = true;

            // The nested entry IDs come from later in the same save: read them when the message goes out.
            $this->dispatch(function () use ($room, $message, $rootId): void {
                foreach ($message['t'] === 'saved' && $rootId !== null ? $this->withIds($message, $rootId) : [$message] as $part) {
                    $this->messages->send($room, $part);
                }
            });
        });
    }

    /**
     * Adds the new IDs of the save to a `saved` message: for each card field the cards that the save
     * replaced (`cards`: field ID => old ID => new ID), and the CKEditor nested entries (`ids`). No
     * message is larger than RoomMessages::EVENT_BYTES: Pusher refuses larger events.
     *
     * - A card field whose list would make the message too large gets no list. Without a list, a
     *   member's rebase deletes no card (CardLists::rebase()).
     * - The IDs that do not fit go in more `saved` messages with only `ids` and `part` (1, 2, …): a
     *   page changes these IDs too, and does nothing else for a part.
     *
     * @param  array<string, mixed>  $message
     * @return list<array<string, mixed>>
     */
    private function withIds(array $message, int $rootId): array
    {
        $cards = [];
        foreach ($this->cardIds[$rootId] ?? [] as $fieldId => $replaced) {
            $next = $cards + [$fieldId => $replaced];
            if (strlen((string) json_encode($message + ['cards' => $next])) <= RoomMessages::EVENT_BYTES) {
                $cards = $next;
            }
        }
        $messages = [$cards === [] ? $message : $message + ['cards' => $cards]];

        $ids = [];
        // The bytes of the message with an empty `ids` map.
        $empty = fn (array $of): int => strlen((string) json_encode($of + ['ids' => new \stdClass]));
        $bytes = $empty($messages[0]);
        foreach ($this->entryIds[$rootId] ?? [] as $old => $new) {
            // "old":new and a comma.
            $size = strlen("$old$new") + 4;
            if ($ids !== [] && $bytes + $size > RoomMessages::EVENT_BYTES) {
                $messages[array_key_last($messages)]['ids'] = $ids;
                $messages[] = ['part' => count($messages)] + array_intersect_key($message, ['t' => 1, 'by' => 1]);
                $ids = [];
                $bytes = $empty($messages[array_key_last($messages)]);
            }
            $ids[$old] = $new;
            $bytes += $size;
        }
        if ($ids !== []) {
            $messages[array_key_last($messages)]['ids'] = $ids;
        }

        return $messages;
    }

    /**
     * Sends the `outside` message of a committed save (changedOutside() calls it after the commit). Every
     * outside save in a scope must reach the room with its paths, else the members' next autosave
     * overwrites the later changes.
     *
     * In a web request, the room gets one message after the response, with the paths of all outside
     * saves of the request. In a console command or a queue job, each save sends its own message at
     * once: a later save can change the same values again.
     *
     * @param  array<string, mixed>  $message
     */
    private function outside(string $room, array $message): void
    {
        if (isset($this->outside[$room])) {
            $paths = [...$this->outside[$room]['paths'], ...$message['paths']];
            $this->outside[$room]['paths'] = array_values(array_unique($paths, SORT_REGULAR));

            return;
        }

        $this->outside[$room] = $message;
        $this->dispatch(function () use ($room): void {
            $message = $this->outside[$room];
            unset($this->outside[$room]);
            $this->messages->send($room, $message);
        });
    }

    /**
     * After the response in a web request, also when the response is an error: the save is committed,
     * and a room without the message overwrites it with the next autosave. A console command or a queue
     * job has no response, and tinker never runs deferred callbacks: at once there.
     */
    private function dispatch(callable $send): void
    {
        app()->runningInConsole() ? $send() : defer($send, always: true);
    }
}
