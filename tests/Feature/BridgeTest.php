<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Http\ConfigController;
use Anvildev\Multiplayer\Http\ExitController;
use Anvildev\Multiplayer\Multiplayer;
use Anvildev\Multiplayer\Relay\Relay;
use Anvildev\Multiplayer\Rooms\RevokedUsers;
use Anvildev\Multiplayer\Rooms\RoomMessages;
use Anvildev\Multiplayer\Rooms\RoomRegistry;
use Anvildev\Multiplayer\Rooms\Rooms;
use Anvildev\Multiplayer\Tests\Content;
use CraftCms\Cms\Cms;
use Illuminate\Contracts\Broadcasting\Broadcaster;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Broadcast;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\RateLimiter;

// The bridge of the `auto` transport: a page that fell back to the HTTP relay and the pages on the
// WebSocket are in one room. Also the exit request of a WebSocket page that leaves.

beforeEach(function () {
    $this->c = Content::make();
    $this->room = Rooms::name('entry', $this->c->entry->id, 1);
    Multiplayer::settings()->transport = 'auto';

    // A broadcaster with the Pusher protocol that records what it sends.
    $this->sent = new class implements Broadcaster
    {
        public array $events = [];

        /** True: as a broadcaster that PHP cannot reach. */
        public bool $fails = false;

        public function auth($request) {}

        public function validAuthenticationResponse($request, $result) {}

        public function broadcast(array $channels, $event, array $payload = []): void
        {
            if ($this->fails) {
                throw new RuntimeException('The broadcaster does not answer.');
            }
            $this->events[] = ['channels' => $channels, 'event' => $event, 'payload' => $payload];
        }
    };
    $sent = $this->sent;
    Broadcast::extend('pusher', fn () => $sent);
    config([
        'broadcasting.default' => 'bridge-test',
        'broadcasting.connections.bridge-test' => ['driver' => 'pusher', 'key' => 'k', 'options' => ['cluster' => 'eu', 'host' => 'api-eu.pusher.com', 'port' => 443, 'scheme' => 'https']],
    ]);
    Broadcast::purge('bridge-test');
});

/** The relay events that the fake broadcaster got. */
function relayEvents(object $sent): array
{
    return array_values(array_filter($sent->events, fn (array $e) => $e['event'] === RoomMessages::RELAY_EVENT));
}

it('sends the fallback options with the auto transport only', function () {
    auth(Cms::config()->security->getAuthGuard())->setUser($this->c->admin);
    $answer = fn () => json_decode(app(ConfigController::class)()->getContent(), true);

    expect($answer()['mode'])->toBe('echo')
        ->and($answer()['fallback']['http'])->toHaveKeys(['active', 'quiet']);

    Multiplayer::settings()->transport = 'echo';
    expect($answer())->not->toHaveKey('fallback');
});

it('forwards a fallback member\'s messages to the WebSocket room, but not a mirror\'s', function () {
    $a = relayCall($this->c->admin, 'join', ['room' => $this->room]);
    relayCall($this->c->admin, 'sync', ['room' => $this->room, 'conn' => $a['conn'], 'cursor' => $a['cursor'], 'messages' => [['t' => 'upd', 'c' => 1, 'd' => 'from the relay']]]);

    $events = relayEvents($this->sent);
    expect($events)->toHaveCount(1)
        ->and($events[0]['channels'])->toBe(["presence-{$this->room}"])
        ->and($events[0]['payload']['from']['id'])->toBe($this->c->admin->id)
        ->and($events[0]['payload']['messages'][0])->toMatchArray(['d' => 'from the relay', 'uid' => $this->c->admin->id]);

    $m = relayCall($this->c->admin2, 'join', ['room' => $this->room, 'mirror' => true]);
    relayCall($this->c->admin2, 'sync', ['room' => $this->room, 'conn' => $m['conn'], 'cursor' => $m['cursor'], 'messages' => [['t' => 'upd', 'c' => 2, 'd' => 'from a mirror']]]);
    expect(relayEvents($this->sent))->toHaveCount(1);
});

it('forwards nothing with the echo transport, where no page falls back', function () {
    Multiplayer::settings()->transport = 'echo';
    $a = relayCall($this->c->admin, 'join', ['room' => $this->room]);
    relayCall($this->c->admin, 'sync', ['room' => $this->room, 'conn' => $a['conn'], 'cursor' => $a['cursor'], 'messages' => [['t' => 'upd', 'c' => 1, 'd' => 'x']]]);

    expect(relayEvents($this->sent))->toBe([]);
});

it('splits forwarded messages into events under 10 KB, in order', function () {
    $messages = array_map(fn (int $i) => ['t' => 'upd', 'c' => 1, 'm' => 1, 'i' => $i, 'n' => 5, 'd' => str_repeat((string) $i, 6000)], range(0, 4));
    app(RoomMessages::class)->forward($this->room, ['id' => 1, 'name' => 'A'], $messages);

    $events = relayEvents($this->sent);
    expect($events)->toHaveCount(5)
        ->and(array_map(fn (array $e) => $e['payload']['messages'][0]['i'], $events))->toBe([0, 1, 2, 3, 4]);
    foreach ($events as $event) {
        expect(strlen(json_encode($event['payload'])))->toBeLessThan(10_000);
    }
});

it('counts the sender against the size of a forwarded event', function () {
    // A fallback member with protected fields: `from` has their paths.
    $from = ['id' => 1, 'name' => 'A', 'role' => 'edit', 'protected' => array_map(fn (int $i) => ['fields', "longFieldHandle$i", 'readonly'], range(1, 60))];
    $messages = array_map(fn (int $i) => ['t' => 'upd', 'c' => 1, 'i' => $i, 'd' => str_repeat('x', 4000)], range(0, 3));
    app(RoomMessages::class)->forward($this->room, $from, $messages);

    $events = relayEvents($this->sent);
    expect(strlen(json_encode($from)))->toBeGreaterThan(2000)
        ->and(array_merge(...array_map(fn (array $e) => array_column($e['payload']['messages'], 'i'), $events)))->toBe([0, 1, 2, 3]);
    foreach ($events as $event) {
        expect(strlen(json_encode($event['payload'])))->toBeLessThanOrEqual(RoomMessages::EVENT_BYTES);
    }
});

it('answers 429 when a user used up the forwarded events of a minute, and the relay does not take the messages', function () {
    $a = relayCall($this->c->admin, 'join', ['room' => $this->room]);
    $b = relayCall($this->c->admin2, 'join', ['room' => $this->room, 'mirror' => true]);
    $sync = fn (array $a, string $text) => relayRefusal($this->c->admin, 'sync', ['room' => $this->room, 'conn' => $a['conn'], 'cursor' => $a['cursor'], 'messages' => [['t' => 'upd', 'c' => 1, 'd' => $text]]]);
    $exit = function () {
        $request = Request::create('/', 'POST', server: ['CONTENT_TYPE' => 'application/json'], content: json_encode(['room' => $this->room, 'messages' => [['t' => 'upd', 'c' => 1, 'd' => 'exit']]]));
        try {
            return app(ExitController::class)($request, new Rooms, app(RoomMessages::class))->getStatusCode();
        } catch (Symfony\Component\HttpKernel\Exception\HttpException $e) {
            return $e->getStatusCode();
        }
    };

    expect($sync($a, 'first'))->toBe(200);
    RateLimiter::increment("multiplayer-forward:{$this->c->admin->id}", amount: RoomMessages::FORWARDS_PER_MINUTE);

    expect($sync($a, 'too many'))->toBe(429)
        ->and($exit())->toBe(429)
        ->and(relayEvents($this->sent))->toHaveCount(1);
    // A poll without messages, and another user, are not refused.
    expect(relayRefusal($this->c->admin, 'sync', ['room' => $this->room, 'conn' => $a['conn'], 'cursor' => $a['cursor'], 'messages' => []]))->toBe(200);
    $r = relayCall($this->c->admin2, 'sync', ['room' => $this->room, 'conn' => $b['conn'], 'cursor' => $b['cursor'], 'messages' => [['t' => 'upd', 'c' => 2, 'd' => 'mirror']]]);
    expect(array_column($r['messages'], 'd'))->toBe(['first']);

    // The next minute: the page's retry gets through (its connection timed out, so it joins again).
    $this->travel(61)->seconds();
    $a = relayCall($this->c->admin, 'join', ['room' => $this->room]);
    expect($sync($a, 'again'))->toBe(200);
});

it('counts each forwarded event against the user\'s limit', function () {
    $messages = array_map(fn (int $i) => ['t' => 'upd', 'c' => 1, 'i' => $i, 'd' => str_repeat('x', 6000)], range(0, 4));
    app(RoomMessages::class)->forward($this->room, ['id' => 7, 'name' => 'A'], $messages);

    expect(RateLimiter::attempts('multiplayer-forward:7'))->toBe(5);
});

it('lists only the pages that fell back in peek, not the mirrors', function () {
    relayCall($this->c->admin, 'join', ['room' => $this->room]);
    relayCall($this->c->admin2, 'join', ['room' => $this->room, 'mirror' => true]);

    $users = relayCall($this->c->admin2, 'peek', ['room' => $this->room])['users'];
    expect(array_column($users, 'id'))->toBe([$this->c->admin->id]);
});

it('refuses peek for a user who may not join the room', function () {
    relayCall($this->c->viewer, 'peek', ['room' => $this->room]);
})->throws(Symfony\Component\HttpKernel\Exception\HttpException::class);

it('refuses peek for a revoked user: the relay users are the room\'s presence data', function () {
    relayCall($this->c->admin2, 'join', ['room' => $this->room]);
    app(RevokedUsers::class)->add($this->room, $this->c->admin->id);

    expect(relayRefusal($this->c->admin, 'peek', ['room' => $this->room]))->toBe(403)
        ->and(relayRefusal($this->c->admin2, 'peek', ['room' => $this->room]))->toBe(200);
});

it('forwards the last messages of a WebSocket page that leaves, as an exit', function () {
    auth(Cms::config()->security->getAuthGuard())->setUser($this->c->admin);
    Multiplayer::settings()->transport = 'echo';
    $request = Request::create('/', 'POST', server: ['CONTENT_TYPE' => 'application/json'], content: json_encode([
        'room' => $this->room,
        'messages' => [['t' => 'upd', 'c' => 1, 'd' => 'last words']],
    ]));
    app(ExitController::class)($request, new Rooms, app(RoomMessages::class));

    $events = relayEvents($this->sent);
    expect($events)->toHaveCount(1)
        ->and($events[0]['payload']['from'])->toMatchArray(['id' => $this->c->admin->id, 'exit' => true])
        ->and($events[0]['payload']['messages'][0]['d'])->toBe('last words');
});

it('refuses server message types in an exit request', function () {
    auth(Cms::config()->security->getAuthGuard())->setUser($this->c->admin);
    $request = Request::create('/', 'POST', server: ['CONTENT_TYPE' => 'application/json'], content: json_encode([
        'room' => $this->room,
        'messages' => [['t' => 'saved']],
    ]));
    app(ExitController::class)($request, new Rooms, app(RoomMessages::class));
})->throws(Symfony\Component\HttpKernel\Exception\HttpException::class);

it('refuses an exit request from a revoked user and forwards nothing', function () {
    auth(Cms::config()->security->getAuthGuard())->setUser($this->c->admin);
    Multiplayer::settings()->transport = 'echo';
    app(RevokedUsers::class)->add($this->room, $this->c->admin->id);
    $request = Request::create('/', 'POST', server: ['CONTENT_TYPE' => 'application/json'], content: json_encode([
        'room' => $this->room,
        'messages' => [['t' => 'upd', 'c' => 1, 'd' => 'after the revoke']],
    ]));

    try {
        app(ExitController::class)($request, new Rooms, app(RoomMessages::class));
        $status = 200;
    } catch (Symfony\Component\HttpKernel\Exception\HttpException $e) {
        $status = $e->getStatusCode();
    }

    expect($status)->toBe(403)
        ->and(relayEvents($this->sent))->toBe([]);
});

// One rule for a broadcast to a room: RoomMessages::hasSocket().

/** Sends a server message to the room, and returns what a relay member got from the relay. */
function sendToRoom(string $room): array
{
    $relay = new Relay(Multiplayer::cache());
    $a = $relay->join($room, ['id' => 1, 'name' => 'A']);
    app(RoomMessages::class)->send($room, ['t' => 'saved']);

    return $relay->sync($room, $a['conn'], $relay->member($room, $a['conn'], 1), $a['cursor'], [])['server'];
}

it('broadcasts a server message with the auto and echo transports', function (string $transport) {
    Multiplayer::settings()->transport = $transport;

    expect(sendToRoom($this->room))->toBe([['t' => 'saved']])
        ->and(array_column($this->sent->events, 'event'))->toBe([RoomMessages::EVENT]);
})->with(['auto', 'echo']);

it('sends a server message only to the relay with the http transport or an unknown transport', function (string $transport) {
    Multiplayer::settings()->transport = $transport;

    expect(sendToRoom($this->room))->toBe([['t' => 'saved']])
        ->and($this->sent->events)->toBe([]);
})->with(['http', 'websocket']);

it('sends a server message only to the relay with a log or null broadcaster', function (string $driver) {
    config(['broadcasting.connections.bridge-test' => ['driver' => $driver]]);
    Broadcast::purge('bridge-test');

    expect(RoomMessages::hasSocket())->toBeFalse()
        ->and(RoomMessages::bridges())->toBeFalse()
        ->and(sendToRoom($this->room))->toBe([['t' => 'saved']])
        ->and($this->sent->events)->toBe([]);
})->with(['log', 'null']);

it('sends nothing to a broadcaster without a key: the pages use the relay, and the server has the same rule', function (string $transport) {
    Multiplayer::settings()->transport = $transport;
    config(['broadcasting.connections.bridge-test.key' => '']);
    $relay = new Relay(Multiplayer::cache());
    $from = ['id' => 2, 'name' => 'B', 'protected' => [], 'role' => 'edit'];
    $b = $relay->join($this->room, $from);

    expect(RoomMessages::hasSocket())->toBeFalse()
        ->and(RoomMessages::bridges())->toBeFalse()
        ->and(sendToRoom($this->room))->toBe([['t' => 'saved']]);
    // A relay sync with messages.
    app(RoomMessages::class)->forward($this->room, $from, [['t' => 'upd', 'c' => 1]]);
    expect($this->sent->events)->toBe([]);

    // The room registry does not ask the broadcaster's API.
    Http::fake();
    expect(array_column(app(RoomRegistry::class)->members($this->room), 'id'))->toEqualCanonicalizing([1, 2]);
    Http::assertNothingSent();
})->with(['auto', 'echo']);

// A server message that no member got is a failure.

it('reports a failure when the broadcast fails and the relay room has no member', function (string $transport) {
    Multiplayer::settings()->transport = $transport;
    $this->sent->fails = true;

    expect(app(RoomMessages::class)->send($this->room, ['t' => 'ended']))->toBeFalse();
})->with(['auto', 'echo']);

it('reports success when the broadcast fails but a relay member takes the message', function () {
    $this->sent->fails = true;

    expect(sendToRoom($this->room))->toBe([['t' => 'saved']]);
    app(Relay::class)->join($this->room, ['id' => 2, 'name' => 'B']);
    expect(app(RoomMessages::class)->send($this->room, ['t' => 'ended']))->toBeTrue();
});

it('reports success for an empty room with the http transport: no member is on a WebSocket', function () {
    Multiplayer::settings()->transport = 'http';

    expect(app(RoomMessages::class)->send($this->room, ['t' => 'ended']))->toBeTrue()
        ->and($this->sent->events)->toBe([]);
});

it('reports a failure with the http transport when the cache store refuses the message', function () {
    Multiplayer::settings()->transport = 'http';
    // A store that keeps the member records, but no batch.
    $store = new class extends Illuminate\Cache\ArrayStore
    {
        public function put($key, $value, $seconds)
        {
            return ! str_contains($key, ':batch:') && parent::put($key, $value, $seconds);
        }
    };
    config(['cache.stores.no_batches' => ['driver' => 'no_batches']]);
    Cache::extend('no_batches', fn () => Cache::repository($store));
    Multiplayer::settings()->cacheStore = 'no_batches';
    app(Relay::class)->join($this->room, ['id' => 2, 'name' => 'B']);

    expect(app(RoomMessages::class)->send($this->room, ['t' => 'ended']))->toBeFalse();
});

it('answers 503 to the moderator when no member got the message', function () {
    Multiplayer::settings()->transport = 'echo';
    $this->sent->fails = true;
    $this->actingAs($this->c->admin, Cms::config()->security->getAuthGuard());

    $this->postJson(actionUrl('rooms/end'), ['room' => $this->room])->assertStatus(503);
});
