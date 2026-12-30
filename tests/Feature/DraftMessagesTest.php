<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Rooms\ActiveRooms;
use Anvildev\Multiplayer\Rooms\Memberships;
use Anvildev\Multiplayer\Rooms\Rooms;
use Anvildev\Multiplayer\Rooms\SaveListener;
use Anvildev\Multiplayer\Tests\Content;
use Anvildev\Multiplayer\Tests\RecordingRoomMessages;
use CraftCms\Cms\Cms;
use CraftCms\Cms\Entry\Elements\Entry;
use CraftCms\Cms\Http\Controllers\Elements\ElementDraftsController;
use CraftCms\Cms\Http\Controllers\Elements\SaveElementController;
use CraftCms\Cms\Support\Facades\Drafts;
use CraftCms\Cms\Support\Facades\Elements;

// The messages `applied`, `discarded` and `saved` with `otherSite` (SaveListener::applied(), deleted(),
// saved()), and the cases where no message goes out. The admin is a member of the rooms of site 1. The
// install has a second site.

beforeEach(function () {
    $this->site2 = Content::addSite()->id;
    $this->c = Content::make();
    $this->messages = RecordingRoomMessages::bind();
    app(ActiveRooms::class)->mark($this->c->entry->id);
    $this->entryRoom = Rooms::name(Rooms::ENTRY, $this->c->entry->id, 1);
    $this->draftRoom = Rooms::name(Rooms::DRAFT, $this->c->draft->draftId, 1);
    foreach ([$this->entryRoom, $this->draftRoom] as $room) {
        app(Memberships::class)->record($this->c->admin->id, $room);
    }
    auth(Cms::config()->security->getAuthGuard())->setUser($this->c->admin);
});

/** Lets the request run the controller action $action (null: no route), as Craft's router names it. */
function onRoute(?string $action): void
{
    $route = $action ? app('router')->post('actions/test/'.uniqid(), $action) : null;
    request()->setRouteResolver(fn () => $route);
}

/** A provisional draft of the live entry for the admin, with a changed subtitle. */
function provisionalDraft(Content $c): Entry
{
    $draft = Drafts::createDraft($c->entry, $c->admin->id, provisional: true);
    $draft->setFieldValue('subtitle', 'Changed in the draft');
    Elements::saveElement($draft) || throw new RuntimeException('draft');

    return $draft;
}

it('sends `applied` with the entry URL to the room of the shared draft when it is applied', function () {
    $draft = Entry::find()->draftId($this->c->draft->draftId)->status(null)->one();
    Drafts::applyDraft($draft);

    expect(messagesIn($this, $this->draftRoom))->toBe([[
        't' => 'applied',
        'url' => $this->c->entry->getCpEditUrl(),
        'by' => Rooms::member($this->c->admin),
    ]]);
});

it('sends `applied` to the room of each site of the shared draft', function () {
    $room2 = Rooms::name(Rooms::DRAFT, $this->c->draft->draftId, $this->site2);
    Drafts::applyDraft(Entry::find()->draftId($this->c->draft->draftId)->status(null)->one());

    // Each room gets the URL of the entry in its own site.
    expect(array_column(messagesIn($this, $this->draftRoom), 't'))->toBe(['applied'])
        ->and(array_column(messagesIn($this, $room2), 't'))->toBe(['applied'])
        ->and(messagesIn($this, $room2)[0]['url'])->toContain('site=de')->not->toBe(messagesIn($this, $this->draftRoom)[0]['url']);
});

it('sends `applied` to the room of a draft that was never published, at "Create entry"', function () {
    $new = new Entry;
    $new->sectionId = $this->c->entry->sectionId;
    $new->typeId = $this->c->entry->typeId;
    $new->authorId = $this->c->admin->id;
    $new->title = 'A new entry';
    Drafts::saveElementAsDraft($new, $this->c->admin->id) || throw new RuntimeException('draft');
    $room = Rooms::name(Rooms::DRAFT, $new->draftId, 1);
    // A join marks the draft itself: it has no canonical entry.
    app(ActiveRooms::class)->mark($new->id);

    $entry = Drafts::applyDraft($new);

    expect(messagesIn($this, $room))->toBe([[
        't' => 'applied',
        'url' => $entry->getCpEditUrl(),
        'by' => Rooms::member($this->c->admin),
    ]]);
});

it('sends no `applied` when a provisional draft is applied', function () {
    Drafts::applyDraft(provisionalDraft($this->c));

    expect(array_column(messagesIn($this, $this->draftRoom), 't'))->not->toContain('applied')
        ->and(array_column(messagesIn($this, $this->entryRoom), 't'))->not->toContain('applied');
});

it('sends `discarded` with `by` to the entry room when a member discards their provisional draft', function () {
    $draft = provisionalDraft($this->c);
    onRoute(ElementDraftsController::class.'@destroy');
    Elements::deleteElement($draft, true);

    expect(messagesIn($this, $this->entryRoom))->toBe([['t' => 'discarded', 'by' => Rooms::member($this->c->admin)]]);
});

it('sends no `discarded` for the delete of a provisional draft', function (?string $action, bool $apply) {
    $draft = provisionalDraft($this->c);
    onRoute($action);
    $apply ? Drafts::applyDraft($draft) : Elements::deleteElement($draft, true);

    expect(array_column(messagesIn($this, $this->entryRoom), 't'))->not->toContain('discarded');
})->with([
    'without the discard route' => [null, false],
    'by another action' => [SaveElementController::class.'@store', false],
    'as part of an apply' => [SaveElementController::class.'@store', true],
]);

it('sends `saved` to the room of the save, and `saved` with `otherSite` to the room of the other site', function () {
    request()->headers->set(SaveListener::ROOM_HEADER, $this->entryRoom);
    Drafts::applyDraft(provisionalDraft($this->c));

    expect(array_column(messagesIn($this, $this->entryRoom), 't'))->toBe(['saved'])
        ->and(messagesIn($this, Rooms::name(Rooms::ENTRY, $this->c->entry->id, $this->site2)))
        ->toBe([['t' => 'saved', 'otherSite' => true, 'by' => Rooms::member($this->c->admin)]]);
});
