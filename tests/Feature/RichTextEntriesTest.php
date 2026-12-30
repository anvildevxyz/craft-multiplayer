<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Rooms\ActiveRooms;
use Anvildev\Multiplayer\Rooms\Memberships;
use Anvildev\Multiplayer\Rooms\Rooms;
use Anvildev\Multiplayer\Rooms\SaveListener;
use Anvildev\Multiplayer\Tests\Content;
use Anvildev\Multiplayer\Tests\RecordingRoomMessages;
use CraftCms\Cms\Cms;
use CraftCms\Cms\Database\Table;
use CraftCms\Cms\Entry\Elements\Entry;
use CraftCms\Cms\FieldLayout\FieldLayout;
use CraftCms\Cms\FieldLayout\LayoutElements\CustomField;
use CraftCms\Cms\Support\Facades\Drafts;
use CraftCms\Cms\Support\Facades\Elements;
use CraftCms\Cms\Support\Facades\EntryTypes;
use CraftCms\Cms\Support\Facades\UserPermissions;
use CraftCms\Cms\User\Elements\User;
use Illuminate\Support\Defer\DeferredCallbackCollection;
use Illuminate\Support\Facades\DB;

// Nested entries inside a CKEditor field in a live entry room: RichTextEntries gives a member's
// provisional draft the entries of the other members' drafts, and the `saved` message carries the new IDs
// that Craft gives them when a draft is applied (SaveListener::nestedDuplicated()).

beforeEach(function () {
    $this->c = Content::make(rich: true);
    if (! $this->c->rich) {
        $this->markTestSkipped('craftcms/ckeditor is not installed.');
    }
    // The test install has only this plugin: register the CKEditor field's listeners as its plugin does.
    // One of them changes the <craft-entry> IDs when Craft copies nested entries.
    CraftCms\Ckeditor\Field::registerListeners();
    $this->messages = RecordingRoomMessages::bind();
    app(ActiveRooms::class)->mark($this->c->entry->id);
    $this->room = Rooms::name(Rooms::ENTRY, $this->c->entry->id, $this->c->entry->siteId);

    // A's provisional draft has a new nested entry in `rich`, as the "create entry" button makes it.
    $this->draftA = Drafts::createDraft($this->c->entry, $this->c->admin->id, provisional: true);
    $this->nested = $this->c->addRichEntry($this->draftA, 'From A');
    $this->html = '<p>Text</p><craft-entry data-entry-id="'.$this->nested->id.'">&nbsp;</craft-entry>';
    $this->draftA->setFieldValue('rich', $this->html);
    Elements::saveElement($this->draftA) || throw new RuntimeException('draft A');
});

/** B (admin2, or $user) autosaves the room's HTML into a provisional draft of their own; returns the draft, read again. */
function saveAsB(object $test, bool $member, ?User $user = null): Entry
{
    $user ??= $test->c->admin2;
    if ($member) {
        app(Memberships::class)->record($user->id, $test->room);
    }
    auth(Cms::config()->security->getAuthGuard())->setUser($user);
    $draftB = Drafts::createDraft($test->c->entry, $user->id, provisional: true);
    $draftB->setFieldValue('rich', $test->html);
    Elements::saveElement($draftB) || throw new RuntimeException('draft B');

    return Entry::find()->id($draftB->id)->siteId(1)->drafts(true)->provisionalDrafts(true)->status(null)->one();
}

/** @return list<int> the entry IDs in the `<craft-entry>` tags of an element's `rich` value */
function richEntryIds(Entry $element): array
{
    return $element->getFieldValue('rich')->getChunks(false)
        ->filter(fn ($chunk) => $chunk instanceof CraftCms\Ckeditor\Data\Entry)
        ->map(fn ($chunk) => $chunk->entryId)->values()->all();
}

it('gives a member\'s draft the nested entry of another member\'s draft, without a copy', function () {
    $draftB = saveAsB($this, member: true);

    expect(richEntryIds($draftB))->toBe([$this->nested->id])
        ->and(DB::table(Table::ELEMENTS_OWNERS)->where('ownerId', $draftB->id)->where('elementId', $this->nested->id)->exists())->toBeTrue()
        ->and(DB::table(Table::ENTRIES)->where('primaryOwnerId', $draftB->id)->where('fieldId', $this->c->rich->id)->count())->toBe(0);
});

it('gives each adopted nested entry its own place after the draft\'s own rows', function () {
    $second = $this->c->addRichEntry($this->draftA, 'Also from A');
    $this->html .= '<craft-entry data-entry-id="'.$second->id.'">&nbsp;</craft-entry>';
    $draftB = saveAsB($this, member: true);

    $orders = DB::table(Table::ELEMENTS_OWNERS)->where('ownerId', $draftB->id)->whereIn('elementId', [$this->nested->id, $second->id])
        ->orderBy('sortOrder')->pluck('sortOrder')->map(fn ($order) => (int) $order)->all();
    expect($orders)->toHaveCount(2)
        ->and($orders[1])->toBe($orders[0] + 1);
});

it('leaves a save by somebody who is not in the room to Craft, which copies the entry', function () {
    $draftB = saveAsB($this, member: false);

    $ids = richEntryIds($draftB);
    expect($ids)->toHaveCount(1)
        ->and($ids[0])->not->toBe($this->nested->id)
        ->and(DB::table(Table::ENTRIES)->where('primaryOwnerId', $draftB->id)->where('fieldId', $this->c->rich->id)->pluck('id')->map(fn ($id) => (int) $id)->all())->toBe($ids);
});

it('adopts only entries of another provisional draft of the same entry', function () {
    // An entry of the shared draft (not provisional): RichTextEntries does not take it, Craft copies it.
    $foreign = $this->c->addRichEntry($this->c->draft, 'Of the shared draft');
    $this->html = '<craft-entry data-entry-id="'.$foreign->id.'">&nbsp;</craft-entry>';
    $draftB = saveAsB($this, member: true);

    expect(DB::table(Table::ELEMENTS_OWNERS)->where('ownerId', $draftB->id)->where('elementId', $foreign->id)->exists())->toBeFalse()
        ->and(richEntryIds($draftB))->not->toBe([$foreign->id]);
});

it('does not give a member an entry that is in the trash', function () {
    // Craft keeps the ownership rows of an element in the trash, so that it can be restored.
    Elements::deleteElement($this->nested) || throw new RuntimeException('delete');
    expect(DB::table(Table::ELEMENTS_OWNERS)->where('ownerId', $this->draftA->id)->where('elementId', $this->nested->id)->exists())->toBeTrue();

    $draftB = saveAsB($this, member: true);

    expect(DB::table(Table::ELEMENTS_OWNERS)->where('ownerId', $draftB->id)->where('elementId', $this->nested->id)->exists())->toBeFalse();
});

it('does not give a member an entry of a draft that they may not view', function () {
    // The editor co-edits, but may not view other users' drafts: A's draft is not theirs to see.
    $uid = $this->c->section->uid;
    UserPermissions::saveUserPermissions($this->c->editor->id, array_values(array_diff(
        Content::editorPermissions($uid, coEdit: true),
        ["viewPeerEntryDrafts:$uid", "savePeerEntryDrafts:$uid", "deletePeerEntryDrafts:$uid"],
    )));
    $draftE = saveAsB($this, member: true, user: User::find()->id($this->c->editor->id)->one());

    expect(DB::table(Table::ELEMENTS_OWNERS)->where('ownerId', $draftE->id)->where('elementId', $this->nested->id)->exists())->toBeFalse();
});

it('sends the new IDs of the nested entries with `saved` when a member\'s draft is applied', function () {
    $draftB = saveAsB($this, member: true);
    // A saves: only a member's save sends `saved`.
    app(Memberships::class)->record($this->c->admin->id, $this->room);
    auth(Cms::config()->security->getAuthGuard())->setUser($this->c->admin);
    request()->headers->set(SaveListener::ROOM_HEADER, $this->room);
    Drafts::applyDraft($this->draftA);
    app(DeferredCallbackCollection::class)->invoke();

    $entry = Entry::find()->id($this->c->entry->id)->siteId(1)->status(null)->one();
    [$liveId] = richEntryIds($entry);
    $saved = collect($this->messages->sent)->first(fn ($sent) => $sent[0] === $this->room && $sent[1]['t'] === 'saved');

    expect($liveId)->not->toBe($this->nested->id)
        ->and($saved)->not->toBeNull()
        ->and($saved[1]['ids'] ?? null)->toBe([$this->nested->id => $liveId])
        ->and($draftB->id)->toBeInt();
});

it('sends no IDs when the save copied no nested entry', function () {
    app(Memberships::class)->record($this->c->admin->id, $this->room);
    auth(Cms::config()->security->getAuthGuard())->setUser($this->c->admin);
    $draft = Drafts::createDraft($this->c->entry, $this->c->admin->id, provisional: true);
    $draft->setFieldValue('subtitle', 'Changed');
    Elements::saveElement($draft);
    request()->headers->set(SaveListener::ROOM_HEADER, $this->room);
    Drafts::applyDraft($draft);
    app(DeferredCallbackCollection::class)->invoke();

    $saved = collect($this->messages->sent)->first(fn ($sent) => $sent[0] === $this->room && $sent[1]['t'] === 'saved');
    expect($saved)->not->toBeNull()
        ->and($saved[1])->not->toHaveKey('ids');
});

it('shares a nested entry of a CKEditor field of a nested entry on its own edit page, and sends its new ID with `saved`', function () {
    $c = $this->c;
    // The entry type of the cards gets the CKEditor field, and the first card is the room's entry.
    $block = EntryTypes::getEntryTypeByHandle('textBlock');
    $config = $block->getFieldLayout()->getConfig();
    $config['tabs'][0]['elements'][] = ['type' => CustomField::class, 'fieldUid' => $c->rich->uid];
    $block->setFieldLayout(FieldLayout::createFromConfig(['type' => Entry::class, ...$config]));
    EntryTypes::saveEntryType($block) || throw new RuntimeException('block layout');
    $card = fn () => Entry::find()->id($c->cardIds[0])->siteId(1)->status(null)->one();
    $room = Rooms::name(Rooms::ENTRY, $c->cardIds[0], 1);
    foreach ([$c->admin, $c->admin2] as $user) {
        expect(app(Rooms::class)->join($user, Rooms::ENTRY, $c->cardIds[0], 1))->toBeArray();
    }
    $this->messages = RecordingRoomMessages::bind();
    $guard = auth(Cms::config()->security->getAuthGuard());

    // A's provisional draft of the card has a new nested entry in `rich`.
    $guard->setUser($c->admin);
    $draftA = Drafts::createDraft($card(), $c->admin->id, provisional: true);
    $inside = $c->addRichEntry($draftA, 'Inside the card');
    $html = '<p>Text</p><craft-entry data-entry-id="'.$inside->id.'">&nbsp;</craft-entry>';
    $draftA->setFieldValue('rich', $html);
    Elements::saveElement($draftA) || throw new RuntimeException('draft A');

    // B autosaves the room's HTML: B's draft of the card gets the same nested entry, not a copy.
    $guard->setUser($c->admin2);
    $draftB = Drafts::createDraft($card(), $c->admin2->id, provisional: true);
    $draftB->setFieldValue('rich', $html);
    Elements::saveElement($draftB) || throw new RuntimeException('draft B');
    expect(richEntryIds(Entry::find()->id($draftB->id)->siteId(1)->drafts(true)->provisionalDrafts(true)->status(null)->one()))->toBe([$inside->id])
        ->and(DB::table(Table::ELEMENTS_OWNERS)->where('ownerId', $draftB->id)->where('elementId', $inside->id)->exists())->toBeTrue();

    // A saves on the card's page: the room gets the new ID.
    $guard->setUser($c->admin);
    request()->headers->set(SaveListener::ROOM_HEADER, $room);
    Drafts::applyDraft($draftA);
    [$saved] = messagesIn($this, $room);
    [$liveId] = richEntryIds($card());

    expect($liveId)->not->toBe($inside->id)
        ->and($saved['t'])->toBe('saved')
        ->and($saved['ids'])->toBe([$inside->id => $liveId]);
});
