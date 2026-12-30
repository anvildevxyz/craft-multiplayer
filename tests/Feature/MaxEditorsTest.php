<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Multiplayer;
use Anvildev\Multiplayer\Relay\Relay;
use Anvildev\Multiplayer\Rooms\Memberships;
use Anvildev\Multiplayer\Rooms\RecentJoins;
use Anvildev\Multiplayer\Rooms\RoomRegistry;
use Anvildev\Multiplayer\Rooms\Rooms;
use Anvildev\Multiplayer\Settings;
use Anvildev\Multiplayer\Tests\Content;
use CraftCms\Cms\Cms;
use Illuminate\Support\Facades\Log;

// The editor limit of a room: the setting `maxEditors`. The limit counts users, not tabs, and
// watchers do not count. An editor who finds the room full edits alone.

beforeEach(function () {
    $this->c = Content::make();
    $this->room = Rooms::name(Rooms::ENTRY, $this->c->entry->id, 1);
    $this->relay = new Relay(Multiplayer::cache());
    Multiplayer::settings()->transport = 'http';
    Multiplayer::settings()->maxEditors = 2;
    $this->guard = Cms::config()->security->getAuthGuard();
});

/** A page of a user in the live entry room: the join check, and a relay connection. */
function enterRoom(object $t, object $user): array|false
{
    $member = app(Rooms::class)->join($user, Rooms::ENTRY, $t->c->entry->id, 1);
    if ($member !== false) {
        $t->relay->join($t->room, $member);
    }
    // The room registry keeps its list for some seconds: the next join reads the new one.
    app(RoomRegistry::class)->forget($t->room);

    return $member;
}

/** Gives the viewer the watch permission, and turns on the watch role. */
function viewerMayWatch(Content $c): void
{
    $c->setViewerWatch(true);
    Multiplayer::settings()->watchRole = true;
}

it('has no limit by default', function () {
    Multiplayer::settings()->maxEditors = null;

    foreach ([$this->c->admin, $this->c->admin2, $this->c->editor] as $user) {
        expect(enterRoom($this, $user))->not->toBeFalse();
    }
});

it('refuses a third editor in a room with a limit of two', function () {
    expect(enterRoom($this, $this->c->admin))->not->toBeFalse()
        ->and(enterRoom($this, $this->c->admin2))->not->toBeFalse()
        ->and(app(Rooms::class)->admit($this->c->editor, Rooms::ENTRY, $this->c->entry->id, 1))->toBe(Rooms::FULL);
    // The refused editor is not in the room: no recent join.
    expect(array_keys((new RecentJoins(Multiplayer::cache()))->of($this->room)))->toEqualCanonicalizing([$this->c->admin->id, $this->c->admin2->id]);
});

it('tells the page that the room is full: rooms/keep and the relay join answer 403 with `full`', function () {
    enterRoom($this, $this->c->admin);
    enterRoom($this, $this->c->admin2);
    $this->actingAs($this->c->editor, $this->guard);

    $this->postJson(actionUrl('rooms/keep'), ['room' => $this->room])->assertForbidden()->assertJson(['full' => true]);
    $this->postJson(actionUrl('relay/join'), ['room' => $this->room])->assertForbidden()->assertJson(['full' => true]);
});

it('counts users, not tabs: a second tab of a member always gets in, and two tabs count once', function () {
    expect(enterRoom($this, $this->c->admin))->not->toBeFalse()
        ->and(enterRoom($this, $this->c->admin))->not->toBeFalse()
        ->and(enterRoom($this, $this->c->admin2))->not->toBeFalse()
        // The room is full: a member's next check (a heartbeat, the relay's check, a new tab) still passes.
        ->and(enterRoom($this, $this->c->admin2))->not->toBeFalse()
        ->and(enterRoom($this, $this->c->editor))->toBeFalse();
});

it('forgets the membership of a past member whom the full room refuses: their saves are outside changes', function () {
    Multiplayer::settings()->maxEditors = 1;
    $memberships = app(Memberships::class);
    // The editor was in the room and left it. Then another editor took the place.
    $joined = $this->relay->join($this->room, app(Rooms::class)->join($this->c->editor, Rooms::ENTRY, $this->c->entry->id, 1));
    $this->relay->leave($this->room, $joined['conn']);
    enterRoom($this, $this->c->admin);
    expect($memberships->has($this->c->editor->id, $this->room))->toBeTrue();

    expect(app(Rooms::class)->keep($this->c->editor, Rooms::ENTRY, $this->c->entry->id, 1, null))->toBe(Rooms::FULL)
        ->and($memberships->has($this->c->editor->id, $this->room))->toBeFalse()
        ->and($memberships->has($this->c->admin->id, $this->room))->toBeTrue();
});

it('reads a full room again before it refuses: a second tab of a new member gets in, and the membership stays', function () {
    enterRoom($this, $this->c->admin);
    $left = $this->relay->join($this->room, app(Rooms::class)->join($this->c->admin2, Rooms::ENTRY, $this->c->entry->id, 1));
    // The registry's list is some seconds old: it has the two admins.
    app(RoomRegistry::class)->forget($this->room);
    expect(app(RoomRegistry::class)->members($this->room))->toHaveCount(2);
    $this->relay->leave($this->room, $left['conn']);
    $this->relay->join($this->room, Rooms::member($this->c->editor) + ['role' => Rooms::EDIT]);
    app(Memberships::class)->record($this->c->editor->id, $this->room);

    // The editor's second tab.
    expect(app(Rooms::class)->admit($this->c->editor, Rooms::ENTRY, $this->c->entry->id, 1))->toBeArray()
        ->and(app(Memberships::class)->has($this->c->editor->id, $this->room))->toBeTrue();
});

it('does not count watchers, and lets a watcher into a full room', function () {
    viewerMayWatch($this->c);
    Multiplayer::settings()->maxEditors = 1;

    expect(enterRoom($this, $this->c->viewer)['role'] ?? null)->toBe(Rooms::WATCH)
        ->and(enterRoom($this, $this->c->admin))->not->toBeFalse()
        ->and(enterRoom($this, $this->c->editor))->toBeFalse();

    // A second watcher in the full room: the viewer's own second tab, as a watcher again.
    expect(enterRoom($this, $this->c->viewer)['role'] ?? null)->toBe(Rooms::WATCH);
});

it('does not count a watcher on the WebSocket: the recent joins keep the role', function () {
    // Ably has no API that lists the WebSocket members: the registry reads the recent joins.
    Multiplayer::settings()->transport = 'echo';
    config(['broadcasting.default' => 'ably-test', 'broadcasting.connections.ably-test' => ['driver' => 'ably', 'key' => 'a:b']]);
    viewerMayWatch($this->c);
    Multiplayer::settings()->maxEditors = 1;
    // A watcher's join on the WebSocket: only the recent joins know their role.
    app(Rooms::class)->join($this->c->viewer, Rooms::ENTRY, $this->c->entry->id, 1);

    expect((new RecentJoins(Multiplayer::cache()))->of($this->room)[$this->c->viewer->id]['member']['role'])->toBe(Rooms::WATCH)
        ->and(app(RoomRegistry::class)->members($this->room))->toHaveCount(1)
        ->and(enterRoom($this, $this->c->admin))->not->toBeFalse();
});

it('writes a recent join again when the role of the user changed, also when the join is fresh', function () {
    $joins = new RecentJoins(Multiplayer::cache());
    $member = Rooms::member($this->c->viewer);
    $joins->record($this->room, $this->c->viewer->id, $member + ['role' => Rooms::WATCH]);
    // The user now may edit: the new role is written at once, so the editor limit counts them.
    $joins->record($this->room, $this->c->viewer->id, $member + ['role' => Rooms::EDIT]);

    expect($joins->of($this->room)[$this->c->viewer->id]['member']['role'])->toBe(Rooms::EDIT);
});

it('checks the setting: an integer from 1, or null', function (mixed $value, ?int $kept) {
    Log::spy();
    $settings = new Settings;
    $settings->maxEditors = $value;
    $settings->sanitize();

    expect($settings->maxEditors)->toBe($kept);
})->with([
    'no limit' => [null, null],
    'two' => [2, 2],
    'zero' => [0, null],
    'too many' => [Settings::MAX_EDITORS_MAX + 1, null],
]);
