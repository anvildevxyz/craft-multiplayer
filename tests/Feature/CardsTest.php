<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Http\CardsController;
use Anvildev\Multiplayer\Rooms\ActiveRooms;
use Anvildev\Multiplayer\Rooms\CardLists;
use Anvildev\Multiplayer\Rooms\Memberships;
use Anvildev\Multiplayer\Rooms\Rooms;
use Anvildev\Multiplayer\Rooms\SaveListener;
use Anvildev\Multiplayer\Tests\Content;
use Anvildev\Multiplayer\Tests\RecordingRoomMessages;
use CraftCms\Cms\Cms;
use CraftCms\Cms\Database\Table;
use CraftCms\Cms\Element\NestedElementManager;
use CraftCms\Cms\Entry\Elements\Entry;
use CraftCms\Cms\Support\Facades\Drafts;
use CraftCms\Cms\Support\Facades\Elements;
use Illuminate\Http\Request;
use Illuminate\Support\Defer\DeferredCallbackCollection;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\DB;
use Symfony\Component\HttpKernel\Exception\HttpException;

// The card lists of a live entry room (src/Rooms/CardLists.php).
// A is admin, B is admin2. Each test starts from the live entry with two cards.

beforeEach(function () {
    $this->c = Content::make();
    $this->lists = app(CardLists::class);
    $this->e = $this->c->entry->id;
    $this->f = $this->c->cards->id;
});

/** B's provisional draft, made by adopt on the live entry. */
function draftOfB(object $t): Entry
{
    $r = $t->lists->adopt($t->c->admin2, $t->e, 1, $t->e, $t->f, $t->c->cardIds);

    return Entry::find()->id($r['ownerId'])->siteId(1)->drafts(true)->provisionalDrafts(true)->status(null)->one();
}

/** A's provisional draft with a third card, as Craft's cards view adds it. Returns [draft, card]. */
function draftOfAWithCard(object $t): array
{
    $draftA = Drafts::createDraft($t->c->entry, $t->c->admin->id, provisional: true);

    return [$draftA, $t->c->addCard($draftA, null, 'Card of A', 3)];
}

it('makes a provisional draft for a user without one, and leaves the entry as it is', function () {
    expect(cardRows($this->e, $this->f))->toHaveCount(2);

    $r = $this->lists->adopt($this->c->admin2, $this->e, 1, $this->e, $this->f, $this->c->cardIds);
    $draftB = Entry::find()->id($r['ownerId'])->siteId(1)->drafts(true)->provisionalDrafts(true)->status(null)->one();

    expect($r['created'])->toBeTrue()
        ->and($draftB?->isProvisionalDraft)->toBeTrue()
        ->and($draftB->draftCreatorId)->toBe($this->c->admin2->id)
        ->and(cardRows($this->e, $this->f))->toBe($this->c->cardIds);
});

it("makes no draft and answers 409 while Craft's lock for B's provisional draft is busy", function () {
    // An autosave of B holds the lock: it makes B's provisional draft now.
    $lock = Cache::lock("provisional-draft:{$this->e}:{$this->c->admin2->id}", 15);
    expect($lock->get())->toBeTrue();
    auth(Cms::config()->security->getAuthGuard())->setUser($this->c->admin2);
    $request = Request::create('/', 'POST', server: ['CONTENT_TYPE' => 'application/json'], content: json_encode([
        'room' => Rooms::name(Rooms::ENTRY, $this->e, 1),
        'ownerId' => $this->e,
        'fieldId' => $this->f,
        'ids' => $this->c->cardIds,
    ]));

    $status = 200;
    try {
        app(CardsController::class)->adopt($request, app(Rooms::class), $this->lists);
    } catch (HttpException $e) {
        $status = $e->getStatusCode();
    } finally {
        $lock->release();
    }

    expect($status)->toBe(409)
        ->and(Entry::find()->draftOf($this->e)->provisionalDrafts(true)->draftCreator($this->c->admin2->id)->status(null)->exists())->toBeFalse();
});

it("gives B's draft A's new card in order, and the card stays A's", function () {
    $draftB = draftOfB($this);
    [$draftA, $card] = draftOfAWithCard($this);
    $room = [...$this->c->cardIds, $card->id];
    expect(cardRows($draftA->id, $this->f))->toBe($room);

    $r = $this->lists->adopt($this->c->admin2, $this->e, 1, $draftB->id, $this->f, $room);

    expect($r['created'])->toBeFalse()
        ->and(cardRows($draftB->id, $this->f))->toBe($room)
        ->and(Entry::find()->id($card->id)->siteId(1)->status(null)->one()?->getPrimaryOwnerId())->toBe($draftA->id);
});

it('takes a new order, and a removed card loses only the ownership row', function () {
    $draftB = draftOfB($this);
    [$draftA, $card] = draftOfAWithCard($this);
    [$first, $second] = $this->c->cardIds;

    $this->lists->adopt($this->c->admin2, $this->e, 1, $draftB->id, $this->f, [$card->id, $second, $first]);
    expect(cardRows($draftB->id, $this->f))->toBe([$card->id, $second, $first]);

    $this->lists->adopt($this->c->admin2, $this->e, 1, $draftB->id, $this->f, [$card->id, $second]);
    expect(cardRows($draftB->id, $this->f))->toBe([$card->id, $second])
        ->and(Entry::find()->id($first)->siteId(1)->status(null)->exists())->toBeTrue()
        ->and(cardRows($this->e, $this->f))->toBe($this->c->cardIds)
        ->and(cardRows($draftA->id, $this->f))->toBe([...$this->c->cardIds, $card->id]);
});

it('drops cards of a shared draft, non-cards and unknown IDs', function () {
    $draftB = draftOfB($this);
    [, $card] = draftOfAWithCard($this);

    $r = $this->lists->adopt($this->c->admin2, $this->e, 1, $draftB->id, $this->f, [$card->id, $this->c->draftCardId, $this->e, 999999, 'x', -1]);

    expect($r['ids'])->toBe([$card->id]);
});

it('refuses the viewer, another user\'s draft, the shared draft, an unknown field and a draft as the entry', function () {
    $draftB = draftOfB($this);
    [$draftA] = draftOfAWithCard($this);
    $room = $this->c->cardIds;
    $shared = $this->c->draft->id;

    expect($this->lists->adopt($this->c->viewer, $this->e, 1, $this->e, $this->f, $room))->toBeNull()
        ->and($this->lists->adopt($this->c->admin2, $this->e, 1, $draftA->id, $this->f, $room))->toBeNull()
        ->and($this->lists->adopt($this->c->admin2, $this->e, 1, $shared, $this->f, $room))->toBeNull()
        ->and($this->lists->adopt($this->c->admin2, $this->e, 1, $draftB->id, $this->f + 100000, $room))->toBeNull()
        ->and($this->lists->adopt($this->c->admin2, $shared, 1, $shared, $this->f, $room))->toBeNull();
});

it("deletes B's own card when another member removed it", function () {
    $draftB = draftOfB($this);
    [, $card] = draftOfAWithCard($this);
    $cardB = $this->c->addCard($draftB, null, 'Card of B', 9);

    $this->lists->adopt($this->c->admin2, $this->e, 1, $draftB->id, $this->f, [$card->id, $cardB->id]);
    expect(cardRows($draftB->id, $this->f))->toBe([$card->id, $cardB->id]);

    $this->lists->adopt($this->c->admin2, $this->e, 1, $draftB->id, $this->f, [$card->id]);
    expect(Entry::find()->id($cardB->id)->siteId(1)->status(null)->exists())->toBeFalse()
        ->and(cardRows($draftB->id, $this->f))->toBe([$card->id]);
});

it('treats the Addresses field as a card list', function () {
    $draftB = draftOfB($this);

    expect($this->lists->adopt($this->c->admin2, $this->e, 1, $draftB->id, $this->c->address->id, [])['ids'])->toBe([]);
});

it("rebases B's draft on the entry's list, and refuses the viewer", function () {
    $draftB = draftOfB($this);
    [, $card] = draftOfAWithCard($this);
    $this->lists->adopt($this->c->admin2, $this->e, 1, $draftB->id, $this->f, [$card->id]);

    $r = $this->lists->rebase($this->c->admin2, $this->e, 1, $draftB->id, $this->f);

    expect($r['ids'])->toBe($this->c->cardIds)
        ->and(cardRows($draftB->id, $this->f))->toBe($this->c->cardIds)
        ->and($this->lists->rebase($this->c->viewer, $this->e, 1, $this->e, $this->f))->toBeNull();
});

it("moves a card of a discarded draft to B's draft when B still uses it", function () {
    $draftB = draftOfB($this);
    [$draftA, $card] = draftOfAWithCard($this);
    $this->lists->adopt($this->c->admin2, $this->e, 1, $draftB->id, $this->f, [$card->id]);

    Elements::deleteElement($draftA, true);

    $moved = Entry::find()->id($card->id)->siteId(1)->status(null)->one();
    expect($moved?->getPrimaryOwnerId())->toBe($draftB->id)
        ->and(cardRows($draftB->id, $this->f))->toBe([$card->id]);
});

it('returns the entry\'s list on a rebase of the entry itself, and makes no draft', function () {
    $count = fn () => Entry::find()->draftOf($this->e)->provisionalDrafts(true)->draftCreator(null)->status(null)->count();
    $before = $count();

    $r = $this->lists->rebase($this->c->admin, $this->e, 1, $this->e, $this->f);

    expect($r['ids'])->toBe($this->c->cardIds)
        ->and($count())->toBe($before);
});

// A rebase deletes only the cards that the save replaced. A's save sees A's draft: a card that B
// added or changed after that stays in B's draft.

/**
 * A saves the live entry with A's draft, as a member of the room, and returns the save's list of replaced
 * cards of the card field from the `saved` message (SaveListener): old card ID => new card ID.
 *
 * @return array<int, int>
 */
function applyWithMap(object $t, Entry $draft): array
{
    $messages = RecordingRoomMessages::bind();
    $room = Rooms::name(Rooms::ENTRY, $t->e, 1);
    app(ActiveRooms::class)->mark($t->e);
    app(Memberships::class)->record($t->c->admin->id, $room);
    auth(Cms::config()->security->getAuthGuard())->setUser($t->c->admin);
    request()->headers->set(SaveListener::ROOM_HEADER, $room);
    Drafts::applyDraft($draft);
    app(DeferredCallbackCollection::class)->invoke();

    $saved = array_values(array_filter($messages->sent, fn ($sent) => $sent[0] === $room && $sent[1]['t'] === 'saved'));

    return $saved[0][1]['cards'][$t->f] ?? [];
}

/**
 * B's own card that A's draft has too (the room's list), and the map of A's save: the save replaces
 * B's card with a new copy. Returns [B's draft, B's card, the room's list, the map].
 *
 * @return array{0: Entry, 1: Entry, 2: int[], 3: array<int, int>}
 */
function cardOfBSavedByA(object $t): array
{
    $draftB = draftOfB($t);
    $mine = $t->c->addCard($draftB, null, 'Card of B before the save', 10);
    $room = [...$t->c->cardIds, $mine->id];
    $t->lists->adopt($t->c->admin2, $t->e, 1, $draftB->id, $t->f, $room);
    $draftA = Drafts::createDraft($t->c->entry, $t->c->admin->id, provisional: true);
    $t->lists->adopt($t->c->admin, $t->e, 1, $draftA->id, $t->f, $room);

    return [$draftB, $mine, $room, applyWithMap($t, $draftA)];
}

/** True when the card exists and is not in the trash. */
function cardExists(int $id): bool
{
    return Entry::find()->id($id)->siteId(1)->status(null)->exists();
}

it('keeps a card that B added after the save read the drafts, after the new ID of the card before it', function () {
    $draftB = draftOfB($this);
    [$draftA, $card] = draftOfAWithCard($this);
    $room = [...$this->c->cardIds, $card->id];
    $this->lists->adopt($this->c->admin, $this->e, 1, $draftA->id, $this->f, $room);
    $this->lists->adopt($this->c->admin2, $this->e, 1, $draftB->id, $this->f, $room);
    $mine = $this->c->addCard($draftB, null, 'Card of B after the save', 10);

    $map = applyWithMap($this, $draftA);
    $saved = cardRows($this->e, $this->f);
    expect($map)->toHaveKey($card->id);

    $r = $this->lists->rebase($this->c->admin2, $this->e, 1, $draftB->id, $this->f, $map, [...$room, $mine->id]);

    expect($r['ids'])->toBe([...$saved, $mine->id])
        ->and($r['kept'])->toBe([$mine->id])
        ->and(cardRows($draftB->id, $this->f))->toBe([...$saved, $mine->id])
        ->and(cardExists($mine->id))->toBeTrue();
});

it('puts a kept card after the new ID of its previous card, also inside the list', function () {
    $draftB = draftOfB($this);
    [$draftA, $card] = draftOfAWithCard($this);
    [$first, $second] = $this->c->cardIds;
    $room = [$first, $card->id, $second];
    $this->lists->adopt($this->c->admin, $this->e, 1, $draftA->id, $this->f, $room);
    $mine = $this->c->addCard($draftB, null, 'Card of B after the save', 10);
    $this->lists->adopt($this->c->admin2, $this->e, 1, $draftB->id, $this->f, [$first, $card->id, $mine->id, $second]);

    $map = applyWithMap($this, $draftA);
    // The saved order: A's new card between the two cards.
    foreach ([$first, $map[$card->id], $second] as $position => $id) {
        DB::table(Table::ELEMENTS_OWNERS)->where('ownerId', $this->e)->where('elementId', $id)->update(['sortOrder' => $position + 1]);
    }
    // The page list has a chip of a relation field in A's card: not a card of the list.
    $chip = $this->c->entry->id;
    $r = $this->lists->rebase($this->c->admin2, $this->e, 1, $draftB->id, $this->f, $map, [$first, $card->id, $chip, $mine->id, $second]);

    expect($r['ids'])->toBe([$first, $map[$card->id], $mine->id, $second]);
});

it('puts a kept card at the end when the card before it is gone', function () {
    $draftB = draftOfB($this);
    [$first, $second] = $this->c->cardIds;
    $draftA = Drafts::createDraft($this->c->entry, $this->c->admin->id, provisional: true);
    // A removes the first card; B adds a card after it at the same time.
    $this->lists->adopt($this->c->admin, $this->e, 1, $draftA->id, $this->f, [$second]);
    $mine = $this->c->addCard($draftB, null, 'Card of B after the save', 10);
    $this->lists->adopt($this->c->admin2, $this->e, 1, $draftB->id, $this->f, [$first, $mine->id, $second]);

    $map = applyWithMap($this, $draftA);
    $r = $this->lists->rebase($this->c->admin2, $this->e, 1, $draftB->id, $this->f, $map, [$first, $mine->id, $second]);

    expect($r['ids'])->toBe([$second, $mine->id])
        ->and(cardRows($draftB->id, $this->f))->toBe([$second, $mine->id]);
});

it("deletes B's card that the save replaced with a new copy, as before", function () {
    [$draftB, $mine, $room, $map] = cardOfBSavedByA($this);
    $r = $this->lists->rebase($this->c->admin2, $this->e, 1, $draftB->id, $this->f, $map, $room);

    expect($map)->toHaveKey($mine->id)
        ->and($r['ids'])->toBe([...$this->c->cardIds, $map[$mine->id]])
        ->and($r['kept'])->toBe([])
        ->and(cardExists($mine->id))->toBeFalse();
});

it('deletes no card without the list of replaced cards (a message too large to carry it)', function () {
    [$draftB, $mine, , $map] = cardOfBSavedByA($this);
    $r = $this->lists->rebase($this->c->admin2, $this->e, 1, $draftB->id, $this->f);

    expect(cardExists($mine->id))->toBeTrue()
        ->and($r['ids'])->toBe([...$this->c->cardIds, $mine->id, $map[$mine->id]]);
});

it('keeps a changed copy from a slideout edit that the save did not see, in the place of its card', function () {
    $draftB = draftOfB($this);
    [$draftA, $card] = draftOfAWithCard($this);
    [$first, $second] = $this->c->cardIds;
    $room = [$first, $second, $card->id];
    $this->lists->adopt($this->c->admin, $this->e, 1, $draftA->id, $this->f, $room);
    $this->lists->adopt($this->c->admin2, $this->e, 1, $draftB->id, $this->f, $room);
    // B edits the first card in a slideout: Craft makes B's draft a changed copy of it.
    $copy = NestedElementManager::prepareElementForOwner(Entry::find()->id($first)->ownerId($draftB->id)->siteId(1)->status(null)->one(), $draftB);
    expect(cardRows($draftB->id, $this->f))->toBe([$copy->id, $second, $card->id]);

    $map = applyWithMap($this, $draftA);
    $r = $this->lists->rebase($this->c->admin2, $this->e, 1, $draftB->id, $this->f, $map, [$copy->id, $second, $card->id]);

    expect($r['ids'])->toBe([$copy->id, $second, $map[$card->id]])
        ->and($r['kept'])->toBe([$copy->id])
        ->and($r['copies'])->toBe([$copy->id => $first])
        ->and(cardRows($draftB->id, $this->f))->toBe([$copy->id, $second, $map[$card->id]]);
});

it('passes the replaced cards and the page list of a rebase request, refuses a map that is not IDs, and ignores page values that are not IDs', function () {
    [$draftB, $mine, $room, $map] = cardOfBSavedByA($this);

    auth(Cms::config()->security->getAuthGuard())->setUser($this->c->admin2);
    $call = function (array $input) use ($draftB): int|array {
        $request = Request::create('/', 'POST', server: ['CONTENT_TYPE' => 'application/json'], content: json_encode([
            'room' => Rooms::name(Rooms::ENTRY, $this->e, 1), 'ownerId' => $draftB->id, 'fieldId' => $this->f, ...$input,
        ]));
        try {
            return app(CardsController::class)->rebase($request, app(Rooms::class), $this->lists)->getData(true);
        } catch (HttpException $e) {
            return $e->getStatusCode();
        }
    };

    expect($call(['replaced' => ['x' => 1]]))->toBe(422)
        ->and($call(['replaced' => [(string) $mine->id => 'new']]))->toBe(422)
        ->and(cardExists($mine->id))->toBeTrue();

    // JSON object keys are strings: {"<old>": <new>}.
    $r = $call(['replaced' => [(string) $mine->id => $map[$mine->id]], 'ids' => [...$room, null, 'x', -3]]);
    expect($r['ids'])->toBe([...$this->c->cardIds, $map[$mine->id]])
        ->and(cardExists($mine->id))->toBeFalse();
});
