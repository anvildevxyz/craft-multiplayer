<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Multiplayer;
use Anvildev\Multiplayer\Rooms\ActiveRooms;
use Anvildev\Multiplayer\Rooms\CardLists;
use Anvildev\Multiplayer\Rooms\Memberships;
use Anvildev\Multiplayer\Rooms\Rooms;
use Anvildev\Multiplayer\Rooms\SaveListener;
use Anvildev\Multiplayer\Tests\Content;
use Anvildev\Multiplayer\Tests\RecordingRoomMessages;
use CraftCms\Cms\Cms;
use CraftCms\Cms\Database\Table;
use CraftCms\Cms\Entry\Data\EntryType;
use CraftCms\Cms\Entry\Elements\Entry;
use CraftCms\Cms\Entry\Events\EntryMovedToSection;
use CraftCms\Cms\Field\Matrix;
use CraftCms\Cms\FieldLayout\FieldLayout;
use CraftCms\Cms\FieldLayout\LayoutElements\CustomField;
use CraftCms\Cms\FieldLayout\LayoutElements\Entries\EntryTitleField;
use CraftCms\Cms\Http\Controllers\Elements\ElementDraftsController;
use CraftCms\Cms\Support\Facades\Drafts;
use CraftCms\Cms\Support\Facades\Elements;
use CraftCms\Cms\Support\Facades\EntryTypes;
use CraftCms\Cms\Support\Facades\Fields;
use CraftCms\Cms\User\Elements\User;
use Illuminate\Cache\Events\RetrievingKey;
use Illuminate\Cache\Events\RetrievingManyKeys;
use Illuminate\Support\Carbon;
use Illuminate\Support\Defer\DeferredCallbackCollection;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Event;

// A nested entry (an entry of a Matrix field) on its own edit page: its room gets the server messages.
// The admin is in the room of the first card and in the room of the owner entry.

beforeEach(function () {
    $this->c = Content::make();
    [$this->card, $this->card2] = $this->c->cardIds;
    $this->room = Rooms::name(Rooms::ENTRY, $this->card, 1);
    $this->ownerRoom = Rooms::name(Rooms::ENTRY, $this->c->entry->id, 1);
    nestedJoin($this->c->admin, Rooms::ENTRY, $this->card);
    nestedJoin($this->c->admin, Rooms::ENTRY, $this->c->entry->id);
    $this->messages = RecordingRoomMessages::bind();
    nestedActAs($this->c->admin);
});

/**
 * Joins a room as the browser does, and starts a new scope: the listeners of the next save read the
 * marks again, as a new request does.
 */
function nestedJoin(User $user, string $kind, int $id): void
{
    expect(app(Rooms::class)->join($user, $kind, $id, 1))->toBeArray();
    app()->forgetScopedInstances();
}

function nestedActAs(?User $user): void
{
    $guard = auth(Cms::config()->security->getAuthGuard());
    $user === null ? $guard->forgetUser() : $guard->setUser($user);
}

function nestedEntry(int $id): Entry
{
    return Entry::find()->id($id)->siteId(1)->status(null)->one();
}

/** A provisional draft of a card for a user, with a changed text: what an autosave on the card's own edit page makes. */
function nestedDraft(int $cardId, User $user, string $text = 'From the nested page'): Entry
{
    $draft = Drafts::createDraft(nestedEntry($cardId), $user->id, provisional: true);
    $draft->setFieldValue('blockText', $text);
    Elements::saveElement($draft) || throw new RuntimeException('nested draft');

    return $draft;
}

/** The value of the `cards` field as the owner's form posts it: the text of some cards changed. */
function nestedCardsValue(Content $c, array $texts): array
{
    return [
        'sortOrder' => $c->cardIds,
        'entries' => array_map(fn (string $text) => ['type' => 'textBlock', 'fields' => ['blockText' => $text]], $texts),
    ];
}

/** "Save" on the owner's page: the user applies their provisional draft of the owner, which changed some cards. */
function nestedSaveOwner(Content $c, User $user, array $texts): void
{
    $draft = Drafts::createDraft(nestedEntry($c->entry->id), $user->id, provisional: true);
    $draft->setFieldValue('cards', nestedCardsValue($c, $texts));
    Elements::saveElement($draft) || throw new RuntimeException('owner draft');
    Drafts::applyDraft($draft);
}

/** @return list<string> */
function nestedTypes(object $test, string $room): array
{
    return array_column(messagesIn($test, $room), 't');
}

/** Lets the request run a controller action, as Craft's router names it. */
function nestedRoute(string $action): void
{
    $route = app('router')->post('actions/test/'.uniqid(), $action);
    request()->setRouteResolver(fn () => $route);
}

// The mark, and the cost of the check.

it('marks the nested entry and the top owner at the join of a nested entry\'s room', function () {
    $active = app(ActiveRooms::class);

    expect($active->hasNested($this->card))->toBeTrue()
        ->and($active->nestedIds())->toBe([$this->card])
        ->and($active->hasNested($this->card2))->toBeFalse()
        // The owner has no nested mark: it is a root.
        ->and($active->hasNested($this->c->entry->id))->toBeFalse()
        ->and($active->has($this->c->entry->id))->toBeTrue();
});

it('marks the shared draft of a nested entry at the join of its room', function () {
    $draft = Drafts::createDraft(nestedEntry($this->card2), $this->c->admin->id, 'Shared');
    nestedJoin($this->c->admin, Rooms::DRAFT, $draft->draftId);

    expect(app(ActiveRooms::class)->hasNested($draft->id))->toBeTrue()
        ->and(app(ActiveRooms::class)->hasNested($this->card2))->toBeFalse();
});

it('keeps a nested mark for 12 hours after the last join, and writes it again only after 10 minutes', function () {
    $writes = 0;
    Event::listen(Illuminate\Cache\Events\KeyWritten::class, function ($event) use (&$writes) {
        $writes += $event->key === 'multiplayer:active:nested' ? 1 : 0;
    });
    $active = app(ActiveRooms::class);
    $active->mark($this->c->entry->id, $this->card);
    expect($writes)->toBe(0);

    Carbon::setTestNow(Carbon::now()->addSeconds(ActiveRooms::REFRESH_AFTER + 1));
    $active->mark($this->c->entry->id, $this->card2);
    $active->mark($this->c->entry->id, $this->card);
    expect($writes)->toBe(2)
        ->and($active->nestedIds())->toEqualCanonicalizing([$this->card, $this->card2]);

    Carbon::setTestNow(Carbon::now()->addSeconds(ActiveRooms::TTL + 1));
    expect(app(ActiveRooms::class)->nestedIds())->toBe([]);
    Carbon::setTestNow();
});

it('reads the nested marks one time for a save of an owner with many Matrix blocks', function (int $blocks) {
    for ($i = 2; $i < $blocks; $i++) {
        $this->c->addCard($this->c->entry, null, "Card $i", $i + 1);
    }
    app()->forgetScopedInstances();
    $reads = [];
    Event::listen(RetrievingKey::class, function (RetrievingKey $event) use (&$reads) {
        $reads[] = $event->key;
    });
    Event::listen(RetrievingManyKeys::class, function (RetrievingManyKeys $event) use (&$reads) {
        array_push($reads, ...$event->keys);
    });
    // The blocks that Craft saves, each one time: with more than one site, Craft saves a block for each
    // site. Not the new copies of the blocks for a revision of the owner.
    $saved = [];
    Event::listen(CraftCms\Cms\Element\Events\ElementSaved::class, function ($event) use (&$saved) {
        if (Rooms::isNested($event->element) && ! $event->isNew) {
            $saved[$event->element->id] = true;
        }
    });

    // The console saves the owner with its whole list of cards: Craft saves each card.
    nestedActAs(null);
    $owner = nestedEntry($this->c->entry->id);
    $owner->setFieldValue('cards', $owner->getFieldValue('cards')->collect());
    Elements::saveElement($owner) || throw new RuntimeException('owner');

    expect(count($saved))->toBe($blocks)
        ->and(array_count_values($reads)['multiplayer:active:nested'] ?? 0)->toBe(1)
        // Each other read is for the owner itself: not one for each block.
        ->and(count($reads))->toBeLessThanOrEqual(4);
})->with([2, 8]);

it('reads the nested marks again after the memo time', function () {
    $active = app(ActiveRooms::class);
    expect($active->hasNested($this->card2))->toBeFalse();
    app(ActiveRooms::class)->mark($this->c->entry->id, $this->card2);
    expect($active->hasNested($this->card2))->toBeFalse();

    Carbon::setTestNow(Carbon::now()->addSeconds(ActiveRooms::NESTED_MEMO));
    expect($active->hasNested($this->card2))->toBeTrue();
    Carbon::setTestNow();
});

it('sends nothing for a nested entry without a room of its own', function () {
    nestedActAs(null);
    $card = nestedEntry($this->card2);
    $card->setFieldValue('blockText', 'No room');
    Elements::saveElement($card) || throw new RuntimeException('card');
    Drafts::applyDraft(nestedDraft($this->card2, $this->c->admin));
    app(DeferredCallbackCollection::class)->invoke();

    expect($this->messages->sent)->toBe([]);
});

// `saved` and `outside`.

it('makes a provisional draft of the nested entry itself, not of its owner, for an edit on its own page', function () {
    $draft = nestedDraft($this->card, $this->c->admin);

    expect((int) $draft->getCanonicalId())->toBe($this->card)
        ->and($draft->isProvisionalDraft)->toBeTrue()
        ->and((int) $draft->getPrimaryOwnerId())->toBe($this->c->entry->id)
        ->and(Entry::find()->draftOf($this->c->entry->id)->provisionalDrafts(true)->status(null)->exists())->toBeFalse()
        // The autosave itself tells the room nothing.
        ->and(messagesIn($this, $this->room))->toBe([]);
});

it('sends `saved` to the nested entry\'s room when a member applies their own provisional draft of it', function () {
    request()->headers->set(SaveListener::ROOM_HEADER, $this->room);
    Drafts::applyDraft(nestedDraft($this->card, $this->c->admin));

    expect(messagesIn($this, $this->room))->toBe([['t' => 'saved', 'by' => Rooms::member($this->c->admin)]])
        ->and(nestedEntry($this->card)->getFieldValue('blockText'))->toBe('From the nested page')
        // The owner's room hears nothing about a save of a nested entry.
        ->and(messagesIn($this, $this->ownerRoom))->toBe([]);
});

it('sends `outside` with the changed paths to the nested entry\'s room for a save that does not store its state', function (string $case) {
    $c = $this->c;
    // The header alone does not make a save the room's save.
    if ($case !== 'a member, from another page') {
        request()->headers->set(SaveListener::ROOM_HEADER, $this->room);
    }
    match ($case) {
        'console' => nestedActAs(null),
        'not a member' => nestedActAs($c->admin2),
        'a past member' => Carbon::setTestNow(Carbon::now()->addMinutes(46)),
        default => null,
    };
    if ($case === "another user's draft") {
        Drafts::applyDraft(nestedDraft($this->card, $c->admin2));
    } elseif ($case === 'console' || $case === 'a member, without their draft') {
        $card = nestedEntry($this->card);
        $card->setFieldValue('blockText', 'From outside');
        Elements::saveElement($card) || throw new RuntimeException('card');
    } else {
        $user = $case === 'not a member' ? $c->admin2 : $c->admin;
        Drafts::applyDraft(nestedDraft($this->card, $user));
    }
    $messages = messagesIn($this, $this->room);
    Carbon::setTestNow();

    expect(array_column($messages, 't'))->toBe(['outside'])
        ->and($messages[0]['paths'])->toBe([['fields', 'blockText']])
        ->and(isset($messages[0]['by']))->toBe($case !== 'console');
})->with(['console', 'not a member', 'a past member', "another user's draft", 'a member, without their draft', 'a member, from another page']);

it('gives the stored values of a nested entry to a member of its room', function () {
    $request = Illuminate\Http\Request::create('/', 'POST', ['room' => $this->room, 'paths' => [['fields', 'blockText']]]);
    $response = app()->call([app(Anvildev\Multiplayer\Http\StoredController::class), '__invoke'], ['request' => $request]);

    expect(json_decode($response->getContent(), true)['values'])->toBe([['path' => ['fields', 'blockText'], 'value' => 'First card']]);
});

// A save of the owner's page.

it('sends `outside` to the room of a nested entry that a "Save" of the owner\'s page changed, and nothing to the room of one that it did not change', function () {
    nestedJoin($this->c->admin2, Rooms::ENTRY, $this->card2);
    $room2 = Rooms::name(Rooms::ENTRY, $this->card2, 1);
    $this->messages = RecordingRoomMessages::bind();

    // The admin is in the owner's room and in the first card's room, and changes the first card on the owner's page.
    request()->headers->set(SaveListener::ROOM_HEADER, $this->ownerRoom);
    nestedSaveOwner($this->c, $this->c->admin, [$this->card => 'Changed on the owner page']);

    expect(nestedTypes($this, $this->ownerRoom))->toBe(['saved'])
        ->and(messagesIn($this, $this->room))->toBe([['t' => 'outside', 'paths' => [['fields', 'blockText']], 'by' => Rooms::member($this->c->admin)]])
        ->and(messagesIn($this, $room2))->toBe([])
        ->and(nestedEntry($this->card)->getFieldValue('blockText'))->toBe('Changed on the owner page');
});

it('sends nothing to a nested entry\'s room for a save of the owner that saves the nested entry with no changed value', function () {
    nestedActAs(null);
    $owner = nestedEntry($this->c->entry->id);
    $owner->setFieldValue('subtitle', 'Only the owner');
    $owner->setFieldValue('cards', $owner->getFieldValue('cards')->collect());
    Elements::saveElement($owner) || throw new RuntimeException('owner');

    expect(nestedTypes($this, $this->ownerRoom))->toBe(['outside'])
        ->and(messagesIn($this, $this->room))->toBe([]);
});

it('sends nothing to a nested entry\'s room for the copies of it in the drafts of its owner', function () {
    // An autosave of the owner's page makes a copy of the changed card in the user's draft of the owner.
    $draft = Drafts::createDraft(nestedEntry($this->c->entry->id), $this->c->admin2->id, provisional: true);
    $draft->setFieldValue('cards', nestedCardsValue($this->c, [$this->card => 'In a draft of the owner']));
    Elements::saveElement($draft) || throw new RuntimeException('owner draft');
    app(DeferredCallbackCollection::class)->invoke();

    expect($this->messages->sent)->toBe([])
        ->and(nestedEntry($this->card)->getFieldValue('blockText'))->toBe('First card');
});

// `applied`, `discarded`, and a deleted nested entry.

it('sends `applied` to the room of a shared draft of a nested entry, and `outside` to the nested entry\'s room', function () {
    $draft = Drafts::createDraft(nestedEntry($this->card), $this->c->admin->id, 'Shared');
    $draftRoom = Rooms::name(Rooms::DRAFT, $draft->draftId, 1);
    nestedJoin($this->c->admin, Rooms::DRAFT, $draft->draftId);
    $this->messages = RecordingRoomMessages::bind();

    // A member's autosave of the shared draft stores the room's state: no message.
    $draft->setFieldValue('blockText', 'From the shared draft');
    Elements::saveElement($draft) || throw new RuntimeException('draft');
    expect(messagesIn($this, $draftRoom))->toBe([]);
    // Another user's save of it is an outside change.
    nestedActAs($this->c->admin2);
    $fresh = Entry::find()->draftId($draft->draftId)->siteId(1)->status(null)->one();
    $fresh->setFieldValue('blockText', 'From another user');
    Elements::saveElement($fresh) || throw new RuntimeException('draft');
    expect(nestedTypes($this, $draftRoom))->toBe(['outside']);

    nestedActAs($this->c->admin);
    $this->messages = RecordingRoomMessages::bind();
    Drafts::applyDraft(Entry::find()->draftId($draft->draftId)->siteId(1)->status(null)->one());

    expect(messagesIn($this, $draftRoom))->toBe([['t' => 'applied', 'url' => nestedEntry($this->card)->getCpEditUrl(), 'by' => Rooms::member($this->c->admin)]])
        ->and(nestedTypes($this, $this->room))->toBe(['outside']);
});

it('sends `discarded` to the nested entry\'s room when a member discards their provisional draft of it', function () {
    $draft = nestedDraft($this->card, $this->c->admin);
    nestedRoute(ElementDraftsController::class.'@destroy');
    Drafts::discardDraft($draft);

    expect(messagesIn($this, $this->room))->toBe([['t' => 'discarded', 'by' => Rooms::member($this->c->admin)]]);
});

it('revokes the members of a nested entry\'s room when the nested entry is deleted, alone or with its owner', function (bool $withOwner) {
    nestedJoin($this->c->admin2, Rooms::ENTRY, $this->card);
    $this->messages = RecordingRoomMessages::bind();

    Elements::deleteElement(nestedEntry($withOwner ? $this->c->entry->id : $this->card)) || throw new RuntimeException('delete');

    expect(messagesIn($this, $this->room))->toEqualCanonicalizing([
        ['t' => 'revoked', 'userId' => $this->c->admin->id],
        ['t' => 'revoked', 'userId' => $this->c->admin2->id],
    ])
        ->and(messagesIn($this, $this->ownerRoom))->toBe([])
        ->and(app(Memberships::class)->has($this->c->admin->id, $this->room))->toBeFalse();
})->with(['the nested entry' => false, 'its owner' => true]);

it('revokes nobody when Craft deletes a provisional draft or an applied shared draft of a nested entry', function () {
    $shared = Drafts::createDraft(nestedEntry($this->card), $this->c->admin->id, 'Shared');
    nestedJoin($this->c->admin, Rooms::DRAFT, $shared->draftId);
    $this->messages = RecordingRoomMessages::bind();

    Drafts::applyDraft(nestedDraft($this->card, $this->c->admin));
    Drafts::applyDraft(Entry::find()->draftId($shared->draftId)->siteId(1)->status(null)->one());
    app(DeferredCallbackCollection::class)->invoke();

    expect(array_filter($this->messages->sent, fn (array $sent) => $sent[1]['t'] === 'revoked'))->toBe([]);
});

// Inside the nested entry: card lists.

/** Gives the entry type of the cards a Matrix field `inner` in cards view (entry type "leaf"). */
function nestedInnerField(): Matrix
{
    $leaf = new EntryType(['name' => 'Leaf', 'handle' => 'leaf']);
    $leaf->setFieldLayout(FieldLayout::createFromConfig([
        'type' => Entry::class,
        'tabs' => [['name' => 'Content', 'elements' => [['type' => EntryTitleField::class, 'required' => false]]]],
    ]));
    EntryTypes::saveEntryType($leaf) || throw new RuntimeException('leaf');
    $inner = new Matrix(['name' => 'Inner', 'handle' => 'inner', 'viewMode' => Matrix::VIEW_MODE_CARDS]);
    $inner->setEntryTypes([$leaf->uid]);
    Fields::saveField($inner) || throw new RuntimeException('inner');
    nestedAddToBlockLayout($inner->uid);

    return $inner;
}

/** Adds a field to the layout of the entry type "textBlock": the entry type of the cards. */
function nestedAddToBlockLayout(string $fieldUid): void
{
    $block = EntryTypes::getEntryTypeByHandle('textBlock');
    $config = $block->getFieldLayout()->getConfig();
    $config['tabs'][0]['elements'][] = ['type' => CustomField::class, 'fieldUid' => $fieldUid];
    $block->setFieldLayout(FieldLayout::createFromConfig(['type' => Entry::class, ...$config]));
    EntryTypes::saveEntryType($block) || throw new RuntimeException('block layout');
}

/** Adds a card to the field `inner` of an owner: a card, or a provisional draft of a card. */
function nestedLeaf(Matrix $inner, Entry $owner, string $title): Entry
{
    $leaf = new Entry;
    $leaf->fieldId = $inner->id;
    $leaf->setOwnerId($owner->id);
    $leaf->setPrimaryOwnerId($owner->id);
    $leaf->typeId = EntryTypes::getEntryTypeByHandle('leaf')->id;
    $leaf->siteId = $owner->siteId;
    $leaf->title = $title;
    Elements::saveElement($leaf) || throw new RuntimeException('leaf');

    return $leaf;
}

it('shares the card list of a field of the nested entry, and sends the cards that a save replaced', function () {
    $inner = nestedInnerField();
    $c = $this->c;
    nestedJoin($c->admin2, Rooms::ENTRY, $this->card);
    $this->messages = RecordingRoomMessages::bind();
    $draftA = nestedDraft($this->card, $c->admin);
    $leaf = nestedLeaf($inner, $draftA, 'A new card of A');

    // B's page takes the room's list: B gets a provisional draft of the nested entry with A's card.
    $adopted = app(CardLists::class)->adopt($c->admin2, $this->card, 1, $this->card, $inner->id, [$leaf->id]);
    expect($adopted['created'])->toBeTrue()
        ->and($adopted['ids'])->toBe([$leaf->id])
        ->and(cardRows($adopted['ownerId'], $inner->id))->toBe([$leaf->id])
        ->and((int) Entry::find()->id($adopted['ownerId'])->drafts(true)->provisionalDrafts(true)->status(null)->one()->getCanonicalId())->toBe($this->card);

    // A saves on the nested entry's page: Craft gives the card a new ID.
    request()->headers->set(SaveListener::ROOM_HEADER, $this->room);
    Drafts::applyDraft(Entry::find()->id($draftA->id)->siteId(1)->drafts(true)->provisionalDrafts(true)->status(null)->one());
    [$new] = cardRows($this->card, $inner->id);
    [$saved] = messagesIn($this, $this->room);
    expect($saved['t'])->toBe('saved')
        ->and($new)->not->toBe($leaf->id)
        ->and($saved['cards'])->toBe([$inner->id => [$leaf->id => $new]]);

    // B rebases on the saved nested entry.
    $rebased = app(CardLists::class)->rebase($c->admin2, $this->card, 1, $adopted['ownerId'], $inner->id, $saved['cards'][$inner->id], [$leaf->id]);
    expect($rebased['ids'])->toBe([$new])
        ->and(cardRows($adopted['ownerId'], $inner->id))->toBe([$new]);
});

it('leaves the provisional draft of a card out of the card list of the owner', function () {
    // An edit of a card on its own page (or in a slideout) makes a provisional draft of the card, with an
    // ownership row to the card's owner.
    $draft = nestedDraft($this->card, $this->c->admin);
    expect(DB::table(Table::ELEMENTS_OWNERS)->where('elementId', $draft->id)->where('ownerId', $this->c->entry->id)->exists())->toBeTrue();

    $rebased = app(CardLists::class)->rebase($this->c->admin2, $this->c->entry->id, 1, $this->c->entry->id, $this->c->cards->id);
    expect($rebased['ids'])->toBe($this->c->cardIds);

    // Also in the provisional draft of a member of the owner's room: Craft copied the row.
    $ownerDraft = Drafts::createDraft(nestedEntry($this->c->entry->id), $this->c->admin2->id, provisional: true);
    $rebased = app(CardLists::class)->rebase($this->c->admin2, $this->c->entry->id, 1, $ownerDraft->id, $this->c->cards->id);
    expect($rebased['ids'])->toBe($this->c->cardIds);
});

// Access.

it('checks the members of a nested entry\'s room when its top owner moves to another section', function () {
    $c = $this->c;
    nestedJoin($c->editor, Rooms::ENTRY, $this->card);
    app(DeferredCallbackCollection::class)->invokeWhen(fn () => false);
    $this->messages = RecordingRoomMessages::bind();

    // A move that changes nothing for the room revokes nobody.
    event(new EntryMovedToSection(nestedEntry($c->entry->id), $c->section));
    expect(messagesIn($this, $this->room))->toBe([]);

    // The new section is out of the co-edit scope.
    settingsWith(['sections' => '']);
    event(new EntryMovedToSection(nestedEntry($c->entry->id), $c->section));

    expect(messagesIn($this, $this->room))->toEqualCanonicalizing([
        ['t' => 'revoked', 'userId' => $c->admin->id],
        ['t' => 'revoked', 'userId' => $c->editor->id],
    ]);
});

it('gives a member of a nested entry\'s room the protected fields of the nested entry\'s own layout', function () {
    EntryTypes::getEntryTypeByHandle('textBlock')->getFieldLayout()->getField('blockText')->setEditCondition(ADMINS_ONLY);
    $this->c->entry->getFieldLayout()->getField('subtitle')->setEditCondition(ADMINS_ONLY);

    expect(app(Rooms::class)->join($this->c->editor, Rooms::ENTRY, $this->card, 1)['protected'])->toBe(['fields.blockText' => 'readonly'])
        ->and(app(Rooms::class)->join($this->c->admin, Rooms::ENTRY, $this->card, 1)['protected'])->toBe([]);
});

it('needs the co-edit permission of the top owner\'s section for the room of a nested entry', function () {
    $c = $this->c;
    Illuminate\Support\Facades\Gate::forUser($c->editor);
    CraftCms\Cms\Support\Facades\UserPermissions::saveUserPermissions($c->editor->id, array_values(array_diff(
        Content::editorPermissions($c->section->uid, true),
        [Multiplayer::sectionPermission($c->section->uid)],
    )));
    CraftCms\Cms\Support\Facades\UserPermissions::reset();

    expect(app(Rooms::class)->access($c->editor, Rooms::ENTRY, $this->card, 1))->toBeNull()
        ->and(app(Rooms::class)->access($c->admin, Rooms::ENTRY, $this->card, 1)['role'])->toBe(Rooms::EDIT);
});

// A save of the owner's page that replaces the nested entry, and the values that a save really changed.

it('sends `applied` with the new entry to a nested entry\'s room, and no `revoked`, when a "Save" of the owner\'s page replaces the nested entry', function () {
    $c = $this->c;
    $ownerDraft = fn (User $user) => Entry::find()->draftOf($c->entry->id)->provisionalDrafts(true)->draftCreator($user->id)->siteId(1)->status(null)->one();
    nestedJoin($c->admin2, Rooms::ENTRY, $c->entry->id);
    nestedJoin($c->editor, Rooms::ENTRY, $this->card);
    $this->messages = RecordingRoomMessages::bind();

    // B changes the card in a slideout of the owner's page: Craft makes a copy of it in B's draft of the owner.
    nestedActAs($c->admin2);
    $draftB = Drafts::createDraft(nestedEntry($c->entry->id), $c->admin2->id, provisional: true);
    $draftB->setFieldValue('cards', nestedCardsValue($c, [$this->card => 'Changed by B']));
    Elements::saveElement($draftB) || throw new RuntimeException('draft B');
    [$copy] = cardRows($draftB->id, $c->cards->id);
    expect($copy)->not->toBe($this->card);

    // A's page takes the room's card list, and A clicks "Save".
    nestedActAs($c->admin);
    $adopted = app(CardLists::class)->adopt($c->admin, $c->entry->id, 1, $c->entry->id, $c->cards->id, [$copy, $this->card2]);
    expect($adopted['ids'])->toBe([$copy, $this->card2]);
    request()->headers->set(SaveListener::ROOM_HEADER, $this->ownerRoom);
    Drafts::applyDraft($ownerDraft($c->admin));

    // Craft gave the copy a new ID in the entry, and deleted the card.
    [$new] = cardRows($c->entry->id, $c->cards->id);
    expect(Entry::find()->id($this->card)->siteId(1)->status(null)->exists())->toBeFalse()
        ->and($new)->not->toBe($this->card)->not->toBe($copy)
        ->and(messagesIn($this, $this->room))->toBe([[
            't' => 'applied', 'replaced' => true, 'url' => nestedEntry($new)->getCpEditUrl(), 'by' => Rooms::member($c->admin),
        ]])
        ->and(nestedTypes($this, $this->ownerRoom))->toBe(['saved']);
});

/** Gives the entry type of the cards a second text field `blockNote`. */
function nestedNoteField(): void
{
    $note = new CraftCms\Cms\Field\PlainText(['name' => 'Block note', 'handle' => 'blockNote']);
    Fields::saveField($note) || throw new RuntimeException('note');
    nestedAddToBlockLayout($note->uid);
}

it('names only the fields of a nested entry whose stored value a save of the owner changed, not each posted field', function () {
    nestedNoteField();
    $c = $this->c;
    nestedJoin($c->admin2, Rooms::ENTRY, $this->card2);
    $room2 = Rooms::name(Rooms::ENTRY, $this->card2, 1);
    $this->messages = RecordingRoomMessages::bind();

    // The owner's form posts each field of both blocks: one new value in the first, none in the second.
    nestedActAs($c->admin);
    $owner = nestedEntry($c->entry->id);
    $owner->setFieldValue('cards', ['sortOrder' => $c->cardIds, 'entries' => [
        $this->card => ['type' => 'textBlock', 'title' => '', 'fields' => ['blockText' => 'First card', 'blockNote' => 'A new note']],
        $this->card2 => ['type' => 'textBlock', 'fields' => ['blockText' => 'Second card', 'blockNote' => '']],
    ]]);
    Elements::saveElement($owner) || throw new RuntimeException('owner');

    expect(messagesIn($this, $this->room))->toBe([['t' => 'outside', 'paths' => [['fields', 'blockNote']], 'by' => Rooms::member($c->admin)]])
        ->and(messagesIn($this, $room2))->toBe([])
        ->and(nestedEntry($this->card)->getFieldValue('blockNote'))->toBe('A new note');
});

it('sends `outside` to a nested entry\'s room when a revision of the owner is restored', function () {
    $c = $this->c;
    $revisionId = app(CraftCms\Cms\Element\Revisions::class)->createRevision(nestedEntry($c->entry->id), $c->admin->id, force: true);
    nestedActAs(null);
    $card = nestedEntry($this->card);
    $card->setFieldValue('blockText', 'After the revision');
    Elements::saveElement($card) || throw new RuntimeException('card');
    $owner = nestedEntry($c->entry->id);
    $owner->setFieldValue('subtitle', 'After the revision');
    Elements::saveElement($owner) || throw new RuntimeException('owner');
    $this->messages = RecordingRoomMessages::bind();

    nestedActAs($c->admin);
    $revision = Entry::find()->id($revisionId)->revisions()->siteId(1)->status(null)->one();
    app(CraftCms\Cms\Element\Revisions::class)->revertToRevision($revision, $c->admin->id);

    expect(nestedEntry($this->card)->getFieldValue('blockText'))->toBe('First card')
        ->and(messagesIn($this, $this->room))->toBe([['t' => 'outside', 'paths' => [['fields', 'blockText']], 'by' => Rooms::member($c->admin)]]);
});

it('walks the owners only of the nested rooms with a recent join when an entry moves to another section', function () {
    // A nested mark without a recent join of its room: the room has no member to check.
    app(ActiveRooms::class)->mark($this->c->entry->id, $this->card2);
    app(DeferredCallbackCollection::class)->invokeWhen(fn () => false);
    $this->messages = RecordingRoomMessages::bind();
    settingsWith(['sections' => '']);
    $queries = 0;
    DB::listen(function ($query) use (&$queries) {
        // The query of one step of the owner walk (ActiveRooms::rootOf()).
        $queries += str_contains($query->sql, 'contentblocks') && str_contains($query->sql, 'addresses') ? 1 : 0;
    });

    event(new EntryMovedToSection(nestedEntry($this->c->entry->id), $this->c->section));
    app(DeferredCallbackCollection::class)->invoke();

    // One owner walk: for the first card's room. Two steps: the card, then the owner.
    expect($queries)->toBe(2)
        ->and(nestedTypes($this, $this->room))->toBe(['revoked']);
});
