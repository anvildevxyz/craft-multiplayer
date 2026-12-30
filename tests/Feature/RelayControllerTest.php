<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Http\ExitController;
use Anvildev\Multiplayer\Http\RelayController;
use Anvildev\Multiplayer\Multiplayer;
use Anvildev\Multiplayer\Relay\Relay;
use Anvildev\Multiplayer\Rooms\RoomMessages;
use Anvildev\Multiplayer\Rooms\Rooms;
use Anvildev\Multiplayer\Tests\Content;
use Illuminate\Http\Request;
use Symfony\Component\HttpKernel\Exception\HttpException;

// The relay endpoints, called as the browser calls them.

beforeEach(function () {
    $this->c = Content::make();
    $this->room = Rooms::name('entry', $this->c->entry->id, 1);
});

it('sends the last messages and leaves in one sync request', function () {
    $a = relayCall($this->c->admin, 'join', ['room' => $this->room]);
    $b = relayCall($this->c->admin2, 'join', ['room' => $this->room]);

    relayCall($this->c->admin, 'sync', [
        'room' => $this->room, 'conn' => $a['conn'], 'cursor' => $a['cursor'],
        'messages' => [['t' => 'upd', 'c' => 1, 'd' => 'last words']], 'leave' => true,
    ]);

    $r = relayCall($this->c->admin2, 'sync', ['room' => $this->room, 'conn' => $b['conn'], 'cursor' => $b['cursor'], 'messages' => []]);
    expect(array_column($r['messages'], 'd'))->toBe(['last words'])
        ->and(array_column($r['members'], 'id'))->not->toContain($this->c->admin->id);
});

it('keeps the member in the room after a sync request without leave', function () {
    $a = relayCall($this->c->admin, 'join', ['room' => $this->room]);
    $b = relayCall($this->c->admin2, 'join', ['room' => $this->room]);

    relayCall($this->c->admin, 'sync', ['room' => $this->room, 'conn' => $a['conn'], 'cursor' => $a['cursor'], 'messages' => []]);

    $r = relayCall($this->c->admin2, 'sync', ['room' => $this->room, 'conn' => $b['conn'], 'cursor' => $b['cursor'], 'messages' => []]);
    expect(array_column($r['members'], 'id'))->toContain($this->c->admin->id);
});

it('tells a second tab of a user at the join that the first tab is on the relay, and a WebSocket page in peek', function () {
    $first = relayCall($this->c->admin, 'join', ['room' => $this->room]);
    $second = relayCall($this->c->admin, 'join', ['room' => $this->room]);

    expect($first['others'])->toBe(['count' => 0, 'age' => null])
        ->and(array_column($second['members'], 'id'))->toBe([$this->c->admin->id])
        ->and($second['others'])->toBe(['count' => 1, 'age' => 0])
        ->and(relayCall($this->c->admin, 'peek', ['room' => $this->room])['others'])->toBe(['count' => 2, 'age' => 0]);
});

/** The HTTP status of a controller call (200 when it does not refuse the request). */
function refusalOf(Closure $call): int
{
    try {
        $call();
    } catch (HttpException $e) {
        return $e->getStatusCode();
    }

    return 200;
}

it('refuses messages above the size limit in a form request, whose body PHP does not give', function () {
    $b = relayCall($this->c->admin2, 'join', ['room' => $this->room]);
    $a = relayCall($this->c->admin, 'join', ['room' => $this->room]);
    $messages = fn (int $bytes) => [['t' => 'aw', 'd' => str_repeat('x', $bytes)]];

    // As a multipart request on PHP-FPM: the input has the messages, and the body is empty.
    $sync = Request::create('/', 'POST', ['room' => $this->room, 'conn' => $a['conn'], 'cursor' => $a['cursor'], 'messages' => $messages(600_000)]);
    $exit = Request::create('/', 'POST', ['room' => $this->room, 'messages' => $messages(70_000)]);

    expect($sync->getContent())->toBe('')
        ->and(refusalOf(fn () => app(RelayController::class)->sync($sync, new Rooms)))->toBe(413)
        ->and(refusalOf(fn () => app(ExitController::class)($exit, new Rooms, app(RoomMessages::class))))->toBe(413);

    $r = relayCall($this->c->admin2, 'sync', ['room' => $this->room, 'conn' => $b['conn'], 'cursor' => $b['cursor'], 'messages' => []]);
    expect($r['messages'])->toBe([]);
});

it('takes messages under the size limit in a form request', function () {
    $a = relayCall($this->c->admin, 'join', ['room' => $this->room]);
    $sync = Request::create('/', 'POST', ['room' => $this->room, 'conn' => $a['conn'], 'cursor' => $a['cursor'], 'messages' => [['t' => 'aw', 'd' => 'small']]]);

    expect(refusalOf(fn () => app(RelayController::class)->sync($sync, new Rooms)))->toBe(200);
});

it('answers 422 for a connection that is not a string', function (string $action) {
    relayCall($this->c->admin, 'join', ['room' => $this->room]);

    expect(relayRefusal($this->c->admin, $action, ['room' => $this->room, 'conn' => ['x'], 'cursor' => 0, 'messages' => []]))->toBe(422);
})->with(['sync', 'leave']);

it('answers 410 to a connection whose record a poll wrote again after the leave', function () {
    $relay = app(Relay::class);
    $a = $relay->join($this->room, ['id' => 1, 'name' => 'A']);
    $relay->join($this->room, ['id' => 2, 'name' => 'B']);

    // A poll read the record, the leave ran, and the poll writes the record.
    $record = $relay->member($this->room, $a['conn'], 1);
    $relay->leave($this->room, $a['conn']);
    $relay->sync($this->room, $a['conn'], $record, $a['cursor'], []);

    expect($relay->member($this->room, $a['conn'], 1))->toBeNull()
        ->and(array_column($relay->members($this->room), 'id'))->toBe([2])
        ->and(relayRefusal($this->c->admin, 'sync', ['room' => $this->room, 'conn' => $a['conn'], 'cursor' => 0, 'messages' => []]))->toBe(410);
});

it('refuses the join of a user who has the most connections in the room, with 429', function () {
    for ($i = 0; $i < Relay::MAX_CONNECTIONS; $i++) {
        $last = relayCall($this->c->admin, 'join', ['room' => $this->room]);
    }

    expect(relayRefusal($this->c->admin, 'join', ['room' => $this->room]))->toBe(429)
        ->and(relayRefusal($this->c->admin2, 'join', ['room' => $this->room]))->toBe(200)
        ->and(app(Relay::class)->connections($this->room))->toHaveCount(Relay::MAX_CONNECTIONS + 1);

    // A connection that leaves makes room for a new one.
    relayCall($this->c->admin, 'leave', ['room' => $this->room, 'conn' => $last['conn']]);
    expect(relayRefusal($this->c->admin, 'join', ['room' => $this->room]))->toBe(200);
});

it('answers 429 to messages for a room that keeps the most bytes, and takes them again when batches expired', function () {
    // A relay with a small limit: one message fills the room.
    app()->bind(Relay::class, fn () => new Relay(Multiplayer::cache(), 600, null, 100));
    $a = relayCall($this->c->admin, 'join', ['room' => $this->room]);
    $b = relayCall($this->c->admin2, 'join', ['room' => $this->room]);
    $send = fn (string $text) => ['room' => $this->room, 'conn' => $a['conn'], 'cursor' => $a['cursor'], 'messages' => [['t' => 'upd', 'c' => 1, 'd' => $text]]];
    $poll = ['room' => $this->room, 'conn' => $b['conn'], 'cursor' => $b['cursor'], 'messages' => []];

    expect(relayRefusal($this->c->admin, 'sync', $send(str_repeat('a', 200))))->toBe(200)
        ->and(relayRefusal($this->c->admin, 'sync', $send('refused')))->toBe(429)
        // A poll and a server message do not add members' bytes.
        ->and(app(Relay::class)->publish($this->room, ['t' => 'saved']))->toBeTrue();
    $polled = relayCall($this->c->admin2, 'sync', $poll);
    expect($polled['messages'])->toHaveCount(1)
        ->and($polled['server'])->toBe([['t' => 'saved']]);

    $this->travel(Relay::BATCH_TTL + 11)->seconds();
    expect(relayRefusal($this->c->admin, 'sync', $send('later')))->toBe(200);
});
