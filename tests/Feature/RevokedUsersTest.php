<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Multiplayer;
use Anvildev\Multiplayer\Rooms\AccessWatcher;
use Anvildev\Multiplayer\Rooms\ActiveRooms;
use Anvildev\Multiplayer\Rooms\RevokedUsers;
use Anvildev\Multiplayer\Rooms\Rooms;
use Anvildev\Multiplayer\Tests\Content;
use Illuminate\Support\Carbon;
use Symfony\Component\HttpKernel\Exception\HttpException;

// The server's list of revoked users of a room: members who join later and the HTTP relay use it.

beforeEach(function () {
    $this->c = Content::make();
    $this->room = Rooms::name('entry', $this->c->entry->id, 1);
    $this->c->setEditorCoEdit(true);
});

it('lists a revoked user for members who join later, until the user joins again with access', function () {
    expect(keepAnswer($this->c->editor, $this->room))->toBe([200, ['ok' => true, 'revoked' => []]]);

    $this->c->setEditorCoEdit(false);
    app(AccessWatcher::class)->check($this->c->editor->id);
    expect(app(RevokedUsers::class)->of($this->room))->toBe([$this->c->editor->id])
        ->and(keepAnswer($this->c->admin, $this->room))->toBe([200, ['ok' => true, 'revoked' => [$this->c->editor->id]]])
        // The revoked user cannot take themselves off the list.
        ->and(keepAnswer($this->c->editor, $this->room)[0])->toBe(403)
        ->and(app(RevokedUsers::class)->of($this->room))->toBe([$this->c->editor->id]);

    // With access again: the heartbeat still does not take the user off the list. The join does.
    $this->c->setEditorCoEdit(true);
    expect(keepAnswer($this->c->editor, $this->room))->toBe([403, ['ok' => false, 'revoked' => [$this->c->editor->id]]])
        ->and((new Rooms)->join($this->c->editor, 'entry', $this->c->entry->id, 1))->toBeArray()
        ->and(keepAnswer($this->c->editor, $this->room))->toBe([200, ['ok' => true, 'revoked' => []]]);
});

it('keeps each room\'s list apart', function () {
    $revoked = app(RevokedUsers::class);
    $other = Rooms::name('entry', $this->c->entry->id, 2);
    $revoked->add($this->room, 7);

    expect($revoked->has($this->room, 7))->toBeTrue()
        ->and($revoked->has($other, 7))->toBeFalse();
    $revoked->readmit($this->room, 7);
    expect($revoked->of($this->room))->toBe([]);
});

it('refuses a relay sync of a revoked user at once, not at the next check', function () {
    $joined = relayCall($this->c->editor, 'join', ['room' => $this->room]);
    app(RevokedUsers::class)->add($this->room, $this->c->editor->id);

    expect(fn () => relayCall($this->c->editor, 'sync', ['room' => $this->room, 'conn' => $joined['conn'], 'cursor' => $joined['cursor'], 'messages' => []]))
        ->toThrow(HttpException::class);
});

it('leaves a revoked user out of the relay\'s member lists, while their connection times out', function () {
    $joined = relayCall($this->c->editor, 'join', ['room' => $this->room]);
    $admin = relayCall($this->c->admin, 'join', ['room' => $this->room]);
    expect(array_column($admin['members'], 'id'))->toContain($this->c->editor->id);

    app(RevokedUsers::class)->add($this->room, $this->c->editor->id);
    $answer = relayCall($this->c->admin, 'sync', ['room' => $this->room, 'conn' => $admin['conn'], 'cursor' => $admin['cursor'], 'messages' => []]);
    expect(array_column($answer['members'], 'id'))->not->toContain($this->c->editor->id)
        ->and(array_column(relayCall($this->c->admin, 'peek', ['room' => $this->room])['users'], 'id'))->not->toContain($this->c->editor->id);
});

it('forgets a revoke after ActiveRooms::TTL, and ignores a value that is not a revoke', function () {
    $cache = Multiplayer::cache();
    $key = "multiplayer:revoked:{$this->room}";
    $cache->put($key, [5 => time() - ActiveRooms::TTL - 1, 6 => time() - 60, 7 => true], ActiveRooms::TTL);
    $revoked = app(RevokedUsers::class);

    expect($revoked->of($this->room))->toBe([6])
        ->and($revoked->has($this->room, 5))->toBeFalse()
        ->and($revoked->has($this->room, 7))->toBeFalse();

    // The next write leaves the old entries out.
    $revoked->add($this->room, 8);
    expect(array_keys($cache->get($key)))->toBe([6, 8]);
});

it('records a revoke over a removal that has ended', function () {
    $revoked = app(RevokedUsers::class);
    $revoked->add($this->room, 7, Carbon::now()->addMinutes(15)->getTimestamp());
    $this->travel(16)->minutes();
    $revoked->add($this->room, 7);

    // The revoke lasts ActiveRooms::TTL from now, not from the removal.
    $this->travel(ActiveRooms::TTL - 60)->seconds();
    expect($revoked->has($this->room, 7))->toBeTrue();
});
