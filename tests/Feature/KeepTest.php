<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Multiplayer;
use Anvildev\Multiplayer\Rooms\ActiveRooms;
use Anvildev\Multiplayer\Rooms\Memberships;
use Anvildev\Multiplayer\Rooms\Rooms;
use Anvildev\Multiplayer\Tests\Content;

// The heartbeat of a page in a WebSocket room: the server checks the member again and keeps the
// room's write-lock mark and the member's room list, which expire 12 hours after the last join.

beforeEach(function () {
    $this->c = Content::make();
    $this->room = Rooms::name('entry', $this->c->entry->id, 1);
});

it('marks the room again and remembers the member again', function () {
    // As after 12 hours: the mark and the member's room list expired.
    Multiplayer::cache()->flush();
    expect(app(ActiveRooms::class)->has($this->c->entry->id))->toBeFalse()
        ->and(app(Memberships::class)->roomsOf($this->c->admin->id))->toBe([]);

    expect(keepAnswer($this->c->admin, $this->room)[0])->toBe(200)
        ->and(app(ActiveRooms::class)->has($this->c->entry->id))->toBeTrue()
        ->and(app(Memberships::class)->roomsOf($this->c->admin->id))->toBe([$this->room]);
});

it('answers 403 when the member may not be in the room any more, and 422 for no room', function () {
    expect(keepAnswer($this->c->viewer, $this->room)[0])->toBe(403)
        ->and(keepAnswer($this->c->admin, 'presence-'.$this->room)[0])->toBe(422)
        ->and(keepAnswer($this->c->admin, 'nothing')[0])->toBe(422);
});
