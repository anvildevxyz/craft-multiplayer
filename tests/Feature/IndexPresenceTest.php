<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Multiplayer;
use Anvildev\Multiplayer\Relay\Relay;
use Anvildev\Multiplayer\Rooms\IndexPresence;
use Anvildev\Multiplayer\Rooms\RecentJoins;
use Anvildev\Multiplayer\Rooms\RoomRegistry;
use Anvildev\Multiplayer\Rooms\Rooms;
use Anvildev\Multiplayer\Tests\Content;
use CraftCms\Cms\Cms;
use CraftCms\Cms\Support\Facades\UserPermissions;
use Illuminate\Cache\ArrayStore;
use Illuminate\Cache\Repository;

// The entry index presence: an entry index page asks for the users who edit its entries now.

beforeEach(function () {
    $this->c = Content::make();
    $this->cache = new Repository(new ArrayStore);
    app()->instance(RoomRegistry::class, new RoomRegistry($this->cache));
    $this->relay = new Relay($this->cache);
    Multiplayer::settings()->transport = 'http';
    $this->guard = Cms::config()->security->getAuthGuard();
    $this->live = Rooms::name(Rooms::ENTRY, $this->c->entry->id, 1);
    $this->shared = Rooms::name(Rooms::DRAFT, $this->c->draft->draftId, 1);
});

/** Puts a user into a room, as a relay member: the join records it (RecentJoins), and the relay has its connection. */
function joinRoom(object $t, string $room, object $user): void
{
    (new RecentJoins($t->cache))->record($room, $user->id, Rooms::member($user));
    $t->relay->join($room, Rooms::member($user));
}

/** The answer for the index rows, as the user. */
function indexPresence(object $t, object $user, array $ids): array
{
    $t->actingAs($user, $t->guard);

    return $t->postJson(actionUrl('rooms/index'), ['ids' => $ids])->assertOk()->json();
}

it('lists the users of a live entry with the link to the entry, without the user who asks', function () {
    joinRoom($this, $this->live, $this->c->admin2);
    joinRoom($this, $this->live, $this->c->editor);
    joinRoom($this, $this->live, $this->c->admin);

    $answer = indexPresence($this, $this->c->admin, [$this->c->entry->id, 999999]);

    $url = $this->c->entry->getCpEditUrl();
    expect($answer['enabled'])->toBeTrue()
        ->and(array_keys($answer['entries']))->toBe([$this->c->entry->id])
        ->and($answer['entries'][$this->c->entry->id])->toEqualCanonicalizing([
            ['id' => $this->c->admin2->id, 'name' => Rooms::member($this->c->admin2)['name'], 'url' => $url],
            ['id' => $this->c->editor->id, 'name' => Rooms::member($this->c->editor)['name'], 'url' => $url],
        ]);
});

it('lists the users of a shared draft on the entry and on the draft\'s own row, with the link to the draft', function () {
    joinRoom($this, $this->shared, $this->c->admin2);

    $answer = indexPresence($this, $this->c->admin, [$this->c->entry->id, $this->c->draft->id]);

    $user = ['id' => $this->c->admin2->id, 'name' => Rooms::member($this->c->admin2)['name'], 'url' => $this->c->draft->getCpEditUrl()];
    expect($answer['entries'])->toEqual([$this->c->entry->id => [$user], $this->c->draft->id => [$user]])
        ->and($user['url'])->toContain('draftId='.$this->c->draft->draftId);
});

it('leaves out the watchers of a room', function () {
    joinRoom($this, $this->live, $this->c->admin2);
    (new RecentJoins($this->cache))->record($this->live, $this->c->viewer->id, ['role' => Rooms::WATCH] + Rooms::member($this->c->viewer));
    $this->relay->join($this->live, ['role' => Rooms::WATCH] + Rooms::member($this->c->viewer));

    $answer = indexPresence($this, $this->c->admin, [$this->c->entry->id]);

    expect(array_column($answer['entries'][$this->c->entry->id], 'id'))->toBe([$this->c->admin2->id]);
});

it('lists a user in two rooms of an entry once', function () {
    joinRoom($this, $this->live, $this->c->admin2);
    joinRoom($this, $this->shared, $this->c->admin2);

    $answer = indexPresence($this, $this->c->admin, [$this->c->entry->id]);

    expect($answer['entries'][$this->c->entry->id])->toHaveCount(1);
});

it('returns no rooms of entries that the user may not view', function () {
    joinRoom($this, $this->live, $this->c->admin2);
    joinRoom($this, $this->shared, $this->c->admin2);
    // A co-editor who may not view the News entries.
    UserPermissions::saveUserPermissions($this->c->editor->id, ['accessCp', Multiplayer::PERMISSION]);
    UserPermissions::reset();

    $answer = indexPresence($this, $this->c->editor, [$this->c->entry->id, $this->c->draft->id]);

    expect($answer)->toBe(['enabled' => true, 'entries' => []]);
});

it('returns no rooms of a kind that is off', function () {
    joinRoom($this, $this->live, $this->c->admin2);
    Multiplayer::settings()->liveEntries = false;

    expect(indexPresence($this, $this->c->admin, [$this->c->entry->id])['entries'])->toBe([]);
});

it('answers that co-editing is off when the transport is off', function () {
    joinRoom($this, $this->live, $this->c->admin2);
    Multiplayer::settings()->transport = 'off';

    expect(indexPresence($this, $this->c->admin, [$this->c->entry->id]))->toBe(['enabled' => false]);
});

it('reads the RoomRegistry cache: a new member shows after its time', function () {
    joinRoom($this, $this->live, $this->c->admin2);
    expect(indexPresence($this, $this->c->admin, [$this->c->entry->id])['entries'][$this->c->entry->id])->toHaveCount(1);

    joinRoom($this, $this->live, $this->c->editor);
    expect(indexPresence($this, $this->c->admin, [$this->c->entry->id])['entries'][$this->c->entry->id])->toHaveCount(1);

    $this->travel(RoomRegistry::CACHE_TTL + 1)->seconds();
    expect(indexPresence($this, $this->c->admin, [$this->c->entry->id])['entries'][$this->c->entry->id])->toHaveCount(2);
});

it('answers 422 when the ids are not a list of entry IDs', function (mixed $ids) {
    $this->actingAs($this->c->admin, $this->guard);

    $this->postJson(actionUrl('rooms/index'), ['ids' => $ids])->assertStatus(422);
})->with([
    'no list' => [['a' => 1]],
    'a string' => [['1']],
    'zero' => [[0]],
    'too many' => [range(1, IndexPresence::MAX_IDS + 1)],
    'missing' => [null],
]);

it('answers 403 to a user without the co-edit permission', function () {
    $this->actingAs($this->c->viewer, $this->guard);

    $this->postJson(actionUrl('rooms/index'), ['ids' => [$this->c->entry->id]])->assertForbidden();
});

it('answers 429 after the limit of a user', function () {
    $this->actingAs($this->c->admin, $this->guard);
    useUpLimit('multiplayer-index');

    $this->postJson(actionUrl('rooms/index'), ['ids' => [$this->c->entry->id]])->assertOk();
    $this->postJson(actionUrl('rooms/index'), ['ids' => [$this->c->entry->id]])->assertStatus(429);
});
