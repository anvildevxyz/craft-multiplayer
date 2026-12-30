<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Diagnostics\Diagnostics;
use Anvildev\Multiplayer\Http\DiagnosticsController;
use Anvildev\Multiplayer\Rooms\Memberships;
use Anvildev\Multiplayer\Rooms\Rooms;
use Anvildev\Multiplayer\Tests\Content;
use Anvildev\Multiplayer\Tests\SigningBroadcaster;
use CraftCms\Cms\Cms;

// The test room of the browser checks: the "Test connection" button opens two connections to the
// admin's own test room and sends a message from one to the other. Only that admin may join it.

beforeEach(function () {
    $this->c = Content::make();
    $this->room = Rooms::testRoom($this->c->admin->id);
});

it('lets an admin join the own test room only, and records nothing', function () {
    $rooms = app(Rooms::class);
    [$kind, $id, $siteId] = Rooms::split($this->room);
    $member = $rooms->join($this->c->admin, $kind, $id, $siteId);

    expect($member)->toBe(Rooms::member($this->c->admin) + ['protected' => [], 'role' => Rooms::EDIT])
        ->and(Rooms::split("presence-$this->room"))->toBe([Rooms::TEST, $this->c->admin->id, 0])
        ->and(Rooms::owns($this->room))->toBeFalse()
        ->and(Rooms::parse($this->room))->toBeNull()
        ->and($rooms->join($this->c->admin2, $kind, $id, $siteId))->toBeFalse()
        ->and(app(Memberships::class)->roomsOf($this->c->admin->id))->toBe([]);
});

it('refuses the test room to a user who is not an admin, also the own one', function () {
    [$kind, $id, $siteId] = Rooms::split(Rooms::testRoom($this->c->editor->id));

    expect(app(Rooms::class)->join($this->c->editor, $kind, $id, $siteId))->toBeFalse()
        ->and(relayRefusal($this->c->editor, 'join', ['room' => Rooms::testRoom($this->c->editor->id)]))->toBe(403);
});

it('signs the WebSocket join of the admin, and refuses another user', function () {
    SigningBroadcaster::register();
    $guard = Cms::config()->security->getAuthGuard();
    $body = ['channel_name' => "presence-$this->room", 'socket_id' => '123.456'];

    $this->actingAs($this->c->admin, $guard)->postJson(actionUrl('auth'), $body)->assertOk();
    $this->actingAs($this->c->admin2, $guard)->postJson(actionUrl('auth'), $body)->assertForbidden();
    $this->actingAs($this->c->editor, $guard)->postJson(actionUrl('auth'), $body)->assertForbidden();
});

it('sends a message through the relay from one test connection to the other', function () {
    $a = relayCall($this->c->admin, 'join', ['room' => $this->room]);
    $b = relayCall($this->c->admin, 'join', ['room' => $this->room]);
    relayCall($this->c->admin, 'sync', ['room' => $this->room, 'conn' => $a['conn'], 'cursor' => $a['cursor'], 'messages' => [['t' => 'diagnostics', 'd' => 'token']]]);
    $answer = relayCall($this->c->admin, 'sync', ['room' => $this->room, 'conn' => $b['conn'], 'cursor' => $b['cursor'], 'messages' => []]);

    expect(array_column($answer['messages'], 'd'))->toBe(['token'])
        ->and(relayRefusal($this->c->admin2, 'join', ['room' => $this->room]))->toBe(403);
});

it('refuses the test room on the room actions that are not the relay', function () {
    $this->actingAs($this->c->admin, Cms::config()->security->getAuthGuard());
    foreach (['rooms/keep', 'rooms/exit', 'rooms/stored', 'relay/peek', 'cards/adopt', 'rooms/end'] as $action) {
        expect($this->postJson(actionUrl($action), ['room' => $this->room])->status())->toBe(422, $action);
    }
});

it('names the test room in the answer of the Test connection button', function () {
    auth(Cms::config()->security->getAuthGuard())->setUser($this->c->admin);
    $answer = app(DiagnosticsController::class)(app(Diagnostics::class))->getData(true);

    expect($answer['room'])->toBe("multiplayer.diagnostics.{$this->c->admin->id}");
});
