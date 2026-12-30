<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Activity\SessionEnded;
use Anvildev\Multiplayer\Multiplayer;
use Anvildev\Multiplayer\Relay\Relay;
use Anvildev\Multiplayer\Rooms\ActiveRooms;
use Anvildev\Multiplayer\Rooms\RecentJoins;
use Anvildev\Multiplayer\Rooms\RevokedUsers;
use Anvildev\Multiplayer\Rooms\RoomRegistry;
use Anvildev\Multiplayer\Rooms\Rooms;
use Anvildev\Multiplayer\Tests\Content;
use Anvildev\Multiplayer\Tests\RecordingRoomMessages;
use Anvildev\Multiplayer\Utilities\LiveSessions;
use CraftCms\Cms\Activity\Models\ActivityEvent;
use CraftCms\Cms\Cms;
use CraftCms\Cms\Support\Facades\UserPermissions;
use CraftCms\Cms\Support\Facades\Users;
use CraftCms\Cms\Utility\Utilities;
use Illuminate\Cache\ArrayStore;
use Illuminate\Cache\Repository;
use Illuminate\Http\Client\ConnectionException;
use Illuminate\Http\Client\Request as ClientRequest;
use Illuminate\Support\Facades\Http;

// The RoomRegistry: the active rooms and their members from the HTTP relay, the broadcaster's API
// and the recent joins; and the Live sessions utility that shows them.

const REGISTRY_ROOM = 'multiplayer.entry.5.1';

/** A Reverb connection whose API is at http://reverb.test:8080. */
function fakeReverb(): void
{
    config([
        'broadcasting.default' => 'registry-test',
        'broadcasting.connections.registry-test' => [
            'driver' => 'reverb', 'key' => 'rkey', 'secret' => 'rsecret', 'app_id' => 'app1',
            'options' => ['host' => 'reverb.test', 'port' => 8080, 'scheme' => 'http'],
        ],
    ]);
}

/**
 * The broadcaster's API answers: room → user IDs.
 *
 * @param  array<string, list<int>>  $rooms
 */
function fakeChannels(array $rooms): void
{
    $channels = [];
    $users = [];
    foreach ($rooms as $room => $ids) {
        $channels["presence-$room"] = ['user_count' => count($ids)];
        $users["reverb.test:8080/apps/app1/channels/presence-$room/users*"] = Http::response(['users' => array_map(fn (int $id) => ['id' => (string) $id], $ids)]);
    }
    Http::fake(['reverb.test:8080/apps/app1/channels?*' => Http::response(['channels' => $channels])] + $users);
}

beforeEach(function () {
    $this->cache = new Repository(new ArrayStore);
    $this->registry = new RoomRegistry($this->cache);
    // Connections that live long enough for the tests that move the time.
    $this->relay = new Relay($this->cache, 600);
    $this->joins = new RecentJoins($this->cache);
    Multiplayer::settings()->transport = 'auto';
    config(['broadcasting.default' => 'null']);
});

it('lists the relay rooms and their members', function () {
    $this->joins->record(REGISTRY_ROOM, 1, ['id' => 1, 'name' => 'Ada']);
    $this->joins->record(REGISTRY_ROOM, 2, ['id' => 2, 'name' => 'Bob']);
    $this->relay->join(REGISTRY_ROOM, ['id' => 1, 'name' => 'Ada']);
    $this->relay->join(REGISTRY_ROOM, ['id' => 2, 'name' => 'Bob', 'role' => 'watch'], mirror: true);

    $rooms = $this->registry->rooms();

    expect($rooms)->toHaveCount(1)
        ->and($rooms[0])->toMatchArray(['room' => REGISTRY_ROOM, 'kind' => 'entry', 'id' => 5, 'siteId' => 1, 'estimated' => false])
        ->and($rooms[0]['seen'])->toBeInt()
        ->and(array_map(fn (array $m) => [$m['id'], $m['name'], $m['role'], $m['transports']], $rooms[0]['members']))->toBe([
            [1, 'Ada', 'edit', ['relay']],
            [2, 'Bob', 'watch', ['websocket']],
        ])
        ->and($this->registry->members(REGISTRY_ROOM))->toHaveCount(2);
});

it('leaves out a room whose joins are recent but whose relay members left, without a WebSocket', function () {
    $this->joins->record(REGISTRY_ROOM, 1, ['id' => 1, 'name' => 'Ada']);

    expect($this->registry->rooms())->toBe([])
        ->and($this->registry->members(REGISTRY_ROOM))->toBe([]);
});

it('lists the WebSocket members from the broadcaster, with signed requests', function () {
    fakeReverb();
    fakeChannels([REGISTRY_ROOM => [1, 3], 'multiplayer.asset.9.1' => [3]]);
    $this->joins->record(REGISTRY_ROOM, 1, ['id' => 1, 'name' => 'Ada']);

    $rooms = $this->registry->rooms();

    expect(array_column($rooms, 'room'))->toEqualCanonicalizing([REGISTRY_ROOM, 'multiplayer.asset.9.1']);
    $entry = collect($rooms)->firstWhere('room', REGISTRY_ROOM);
    expect($entry['estimated'])->toBeFalse()
        ->and(array_map(fn (array $m) => [$m['id'], $m['name'], $m['transports']], $entry['members']))->toBe([
            [1, 'Ada', ['websocket']],
            [3, null, ['websocket']],
        ]);

    // Each request carries a valid signature of the Pusher protocol.
    Http::assertSent(function (ClientRequest $request) {
        parse_str((string) parse_url($request->url(), PHP_URL_QUERY), $query);
        $signature = $query['auth_signature'];
        unset($query['auth_signature']);
        ksort($query);
        $path = (string) parse_url($request->url(), PHP_URL_PATH);
        $signed = implode('&', array_map(fn ($k, $v) => "$k=$v", array_keys($query), $query));

        return $query['auth_key'] === 'rkey' && hash_equals(hash_hmac('sha256', "GET\n$path\n$signed", 'rsecret'), $signature);
    });
});

it('merges a user on the WebSocket and on the relay into one member', function () {
    fakeReverb();
    fakeChannels([REGISTRY_ROOM => [1]]);
    $this->relay->join(REGISTRY_ROOM, ['id' => 1, 'name' => 'Ada']);

    $members = $this->registry->members(REGISTRY_ROOM);

    expect($members)->toHaveCount(1)
        ->and($members[0]['transports'])->toBe(['relay', 'websocket']);
});

it('uses the recent joins when the broadcaster does not answer, and does not throw', function (Closure $fail) {
    fakeReverb();
    Http::fake(['*' => $fail]);
    $this->joins->record(REGISTRY_ROOM, 1, ['id' => 1, 'name' => 'Ada']);
    $this->joins->record(REGISTRY_ROOM, 2, ['id' => 2, 'name' => 'Bob']);
    $this->relay->join(REGISTRY_ROOM, ['id' => 2, 'name' => 'Bob']);

    $rooms = $this->registry->rooms();

    expect($rooms)->toHaveCount(1)
        ->and($rooms[0]['estimated'])->toBeTrue()
        ->and(array_map(fn (array $m) => [$m['id'], $m['transports']], $rooms[0]['members']))->toBe([[2, ['relay']], [1, ['websocket']]])
        ->and((new RoomRegistry($this->cache))->members('multiplayer.entry.6.1'))->toHaveCount(0);
})->with([
    'an error' => fn () => fn () => Http::response('down', 500),
    'no connection' => fn () => fn () => throw new ConnectionException('refused'),
]);

it('counts no users in a room that the broadcaster does not know (404)', function () {
    fakeReverb();
    Http::fake(['*' => Http::response(['error' => 'Not found'], 404)]);
    $this->joins->record(REGISTRY_ROOM, 1, ['id' => 1, 'name' => 'Ada']);

    expect($this->registry->members(REGISTRY_ROOM))->toHaveCount(0);
});

it('uses the recent joins and does not ask the broadcaster when another request makes the list for too long', function () {
    fakeReverb();
    fakeChannels([REGISTRY_ROOM => [1, 2]]);
    $this->joins->record(REGISTRY_ROOM, 1, ['id' => 1, 'name' => 'Ada']);
    // Another request makes the list now, with a slow broadcaster.
    $this->cache->getStore()->lock('multiplayer:registry:rooms:lock', 30)->get();

    $rooms = $this->registry->rooms();

    expect(array_column($rooms[0]['members'], 'id'))->toBe([1])
        ->and($rooms[0]['estimated'])->toBeTrue()
        // The other request's list goes into the cache, not this estimate.
        ->and($this->cache->get('multiplayer:registry:rooms'))->toBeNull();
    Http::assertNothingSent();
});

it('asks the broadcaster for no more rooms after one does not answer', function () {
    fakeReverb();
    $rooms = [REGISTRY_ROOM, 'multiplayer.entry.6.1', 'multiplayer.entry.7.1'];
    Http::fake(fn (ClientRequest $request) => str_contains($request->url(), '/users')
        ? Http::response('down', 500)
        : Http::response(['channels' => array_fill_keys(array_map(fn ($r) => "presence-$r", $rooms), ['user_count' => 1])]));
    foreach ($rooms as $room) {
        $this->joins->record($room, 1, ['id' => 1, 'name' => 'Ada']);
    }

    $found = $this->registry->rooms();

    expect($found)->toHaveCount(3)
        ->and(array_unique(array_column($found, 'estimated')))->toBe([true]);
    Http::assertSentCount(2);
});

it('uses the recent joins for Ably, which has no such API', function () {
    config(['broadcasting.default' => 'ably-test', 'broadcasting.connections.ably-test' => ['driver' => 'ably', 'key' => 'a:b']]);
    Http::fake();
    $this->joins->record(REGISTRY_ROOM, 1, ['id' => 1, 'name' => 'Ada']);

    expect($this->registry->members(REGISTRY_ROOM))->toHaveCount(1);
    Http::assertNothingSent();
});

it('leaves out revoked users', function () {
    $this->relay->join(REGISTRY_ROOM, ['id' => 1, 'name' => 'Ada']);
    $this->relay->join(REGISTRY_ROOM, ['id' => 2, 'name' => 'Bob']);
    $this->joins->record(REGISTRY_ROOM, 1, []);
    (new RevokedUsers($this->cache))->add(REGISTRY_ROOM, 2);

    expect(array_column($this->registry->members(REGISTRY_ROOM), 'id'))->toBe([1]);
});

it('keeps a result for a few seconds', function () {
    fakeReverb();
    $users = [['id' => '1']];
    Http::fake(function () use (&$users) {
        return Http::response(['users' => $users]);
    });

    expect($this->registry->members(REGISTRY_ROOM))->toHaveCount(1);
    $users[] = ['id' => '2'];
    expect($this->registry->members(REGISTRY_ROOM))->toHaveCount(1);

    $this->travel(RoomRegistry::CACHE_TTL + 1)->seconds();
    expect($this->registry->members(REGISTRY_ROOM))->toHaveCount(2);
});

it('keeps a recent join for 45 minutes, and each join writes its time and data', function () {
    fakeReverb();
    fakeChannels([REGISTRY_ROOM => [1]]);
    $this->joins->record(REGISTRY_ROOM, 1, ['id' => 1, 'name' => 'Ada']);
    $first = ActiveRooms::now();

    // The user loads the page again 7 minutes later: the list shows the time of this join.
    $this->travel(420)->seconds();
    $this->joins->record(REGISTRY_ROOM, 1, ['id' => 1, 'name' => 'Ada B.']);

    expect($this->joins->rooms())->toBe([REGISTRY_ROOM])
        ->and($this->joins->of(REGISTRY_ROOM)[1])->toBe(['at' => $first + 420, 'member' => ['id' => 1, 'name' => 'Ada B.']])
        ->and($this->registry->rooms()[0]['seen'])->toBe($first + 420)
        ->and($this->registry->rooms()[0]['members'][0]['seen'])->toBe($first + 420);

    $this->travel(RecentJoins::RECENT + 1)->seconds();
    expect($this->joins->rooms())->toBe([])
        ->and($this->joins->of(REGISTRY_ROOM))->toBe([]);
});

it('records the join of a user in a room', function () {
    $c = Content::make();
    $room = Rooms::name(Rooms::ENTRY, $c->entry->id, 1);

    (new Rooms)->join($c->admin, Rooms::ENTRY, $c->entry->id, 1);

    expect(app(RecentJoins::class)->of($room))->toHaveKey($c->admin->id)
        ->and(app(RecentJoins::class)->rooms())->toContain($room);
});

it('counts the relay requests of the last full minute', function () {
    $this->travelTo(now()->startOfMinute());
    $joined = $this->relay->join(REGISTRY_ROOM, ['id' => 1, 'name' => 'Ada']);
    $this->joins->record(REGISTRY_ROOM, 1, []);
    $sync = fn () => $this->relay->sync(REGISTRY_ROOM, $joined['conn'], $this->relay->member(REGISTRY_ROOM, $joined['conn'], 1), 0, []);
    $sync();
    $sync();
    $sync();
    expect($this->registry->rooms()[0]['relayRequests'])->toBe(0);

    $this->travel(1)->minutes();
    $sync();
    expect((new RoomRegistry($this->cache))->rooms()[0]['relayRequests'])->toBe(3);

    $this->travel(1)->minutes();
    expect((new RoomRegistry($this->cache))->rooms()[0]['relayRequests'])->toBe(1);
});

describe('the Live sessions utility', function () {
    beforeEach(function () {
        $this->c = Content::make();
        Users::activateUser($this->c->editor);
    });

    it('shows the utility to moderators only, and answers 403 to others', function () {
        $guard = Cms::config()->security->getAuthGuard();
        $url = '/'.Cms::config()->cpTrigger.'/utilities/'.LiveSessions::id();

        $this->actingAs($this->c->editor, $guard);
        expect(app(Utilities::class)->checkAuthorization(LiveSessions::class))->toBeFalse();
        $this->get($url)->assertForbidden();

        UserPermissions::saveUserPermissions($this->c->editor->id, [...Content::editorPermissions($this->c->section->uid, false), Multiplayer::MODERATE_PERMISSION]);
        UserPermissions::reset();
        expect(app(Utilities::class)->checkAuthorization(LiveSessions::class))->toBeTrue();
        $this->get($url)->assertOk();

        $this->actingAs($this->c->admin, $guard);
        expect(app(Utilities::class)->checkAuthorization(LiveSessions::class))->toBeTrue();
        $this->get($url)->assertOk();
    });

    it('lists the rooms with their element, members, roles, transports, activity and the relay load', function () {
        $room = Rooms::name(Rooms::ENTRY, $this->c->entry->id, 1);
        $member = ['id' => $this->c->admin->id, 'name' => 'Ada <b>'];
        app(RecentJoins::class)->record($room, $this->c->admin->id, $member);
        $relay = new Relay(Multiplayer::cache(), 600);
        $this->travelTo(now()->startOfMinute());
        $joined = $relay->join($room, $member);
        $relay->sync($room, $joined['conn'], $relay->member($room, $joined['conn'], $this->c->admin->id), 0, []);
        $this->travel(1)->minutes();
        $this->actingAs($this->c->admin, Cms::config()->security->getAuthGuard());

        $html = LiveSessions::contentHtml();

        expect($html)->toContain('v-pre')
            ->toContain("data-room=\"$room\"")
            ->toContain((string) $this->c->entry->title)
            ->toContain('Ada &lt;b&gt;')
            ->toContain('edit, relay')
            ->toContain('Last seen')
            ->not->toContain('Last activity')
            ->toMatch('/data-relay-load>\s*1\s*</')
            ->toMatch('/data-rooms>\s*1\s*</');
    });

    describe('moderator actions', function () {
        beforeEach(function () {
            $this->room = Rooms::name(Rooms::ENTRY, $this->c->entry->id, 1);
            $this->c->setEditorCoEdit(true);
            // Three members on the HTTP relay: the admins and the editor.
            $relay = new Relay(Multiplayer::cache(), 600);
            foreach ([$this->c->admin, $this->c->admin2, $this->c->editor] as $user) {
                $relay->join($this->room, (new Rooms)->join($user, Rooms::ENTRY, $this->c->entry->id, 1));
            }
            $this->guard = Cms::config()->security->getAuthGuard();
            // A moderator who is no admin.
            $this->moderator = function (bool $view = true): void {
                UserPermissions::saveUserPermissions($this->c->viewer->id, [...($view ? Content::editorPermissions($this->c->section->uid, false) : ['accessCp']), Multiplayer::MODERATE_PERMISSION]);
                UserPermissions::reset();
                $this->actingAs($this->c->viewer, $this->guard);
            };
        });

        it('has "End session" for each room and "Remove" for each other member', function () {
            $this->actingAs($this->c->admin, $this->guard);
            $html = LiveSessions::contentHtml();

            expect($html)->toContain('/multiplayer/rooms/end"')
                ->toContain('/multiplayer/rooms/remove"')
                ->toContain('name="room" value="'.$this->room.'"')
                ->toContain('data-mp-confirm=')
                // Craft's button. The columns take the width of their content, and a member is one line.
                ->toContain('<craft-button type="submit"')
                ->toContain('style="table-layout: auto"')
                ->not->toContain('flex-wrap')
                ->toContain('name="userId" value="'.$this->c->editor->id.'"')
                ->toContain('name="userId" value="'.$this->c->admin2->id.'"')
                // Not for the moderator themselves.
                ->not->toContain('name="userId" value="'.$this->c->admin->id.'"');
        });

        it('shows a moderator who is no admin only the rooms they may view, and no "Remove" for an admin', function () {
            ($this->moderator)();
            expect(LiveSessions::contentHtml())->toContain('name="room" value="'.$this->room.'"')
                ->toContain('name="userId" value="'.$this->c->editor->id.'"')
                ->not->toContain('name="userId" value="'.$this->c->admin2->id.'"');

            ($this->moderator)(view: false);
            expect(LiveSessions::contentHtml())->not->toContain($this->room);
        });

        it('ends a session from a form: the same message and log, a redirect back, and the list without its members', function () {
            $messages = RecordingRoomMessages::bind();
            $this->actingAs($this->c->admin, $this->guard);
            expect(app(RoomRegistry::class)->rooms())->toHaveCount(1);
            // The members joined in an earlier second than the end.
            sleep(1);

            $this->post(actionUrl('rooms/end'), ['room' => $this->room])->assertRedirect(LiveSessions::url(LiveSessions::ENDED));
            $this->get(LiveSessions::url(LiveSessions::ENDED))->assertOk()->assertSee('The live session ended.');

            expect($messages->sent)->toBe([[$this->room, ['t' => 'ended', 'by' => Rooms::member($this->c->admin)]]])
                ->and(ActivityEvent::query()->where('eventType', SessionEnded::class)->count())->toBe(1)
                ->and(app(RoomRegistry::class)->rooms())->toBe([]);

            // A member who joins again shows again (the relay uses the clock, not Carbon).
            sleep(1);
            (new Relay(Multiplayer::cache(), 600))->join($this->room, Rooms::member($this->c->editor));
            app(RoomRegistry::class)->forget($this->room);
            expect(array_column(app(RoomRegistry::class)->rooms()[0]['members'] ?? [], 'id'))->toBe([$this->c->editor->id]);
        });

        it('removes a member from a form: a redirect back, and the list without the member', function () {
            RecordingRoomMessages::bind();
            $this->actingAs($this->c->admin, $this->guard);
            expect(app(RoomRegistry::class)->members($this->room))->toHaveCount(3);

            $this->post(actionUrl('rooms/remove'), ['room' => $this->room, 'userId' => $this->c->editor->id])->assertRedirect(LiveSessions::url(LiveSessions::REMOVED));

            expect(array_column(app(RoomRegistry::class)->members($this->room), 'id'))->not->toContain($this->c->editor->id);
        });

        it('goes back with an error when no member gets the message, and changes nothing', function () {
            RecordingRoomMessages::bind()->delivers = false;
            $this->actingAs($this->c->admin, $this->guard);

            $this->post(actionUrl('rooms/end'), ['room' => $this->room])->assertRedirect(LiveSessions::url(LiveSessions::FAILED));
            expect(app(RoomRegistry::class)->rooms())->toHaveCount(1);
            $this->get(LiveSessions::url(LiveSessions::FAILED))->assertOk()->assertSee('The action did not work.');
        });

        it('goes back with an error, not an error page, when a form fails a check', function () {
            RecordingRoomMessages::bind();
            $this->actingAs($this->c->admin, $this->guard);

            // A user who is not in the room any more, and an element that does not exist.
            $this->post(actionUrl('rooms/remove'), ['room' => $this->room, 'userId' => $this->c->viewer->id])->assertRedirect(LiveSessions::url(LiveSessions::FAILED));
            $this->post(actionUrl('rooms/end'), ['room' => Rooms::name(Rooms::ENTRY, 999999, 1)])->assertRedirect(LiveSessions::url(LiveSessions::FAILED));
        });

        it('shows a moderator who is no admin the relay load of their rooms only', function () {
            ($this->moderator)(view: false);

            expect(LiveSessions::contentHtml())->toMatch('/data-relay-load>\s*0\s*</')->toMatch('/data-rooms>\s*0\s*</');
        });
    });
});
