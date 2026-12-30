<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Activity\ClaimEnded;
use Anvildev\Multiplayer\Activity\MemberRemoved;
use Anvildev\Multiplayer\Activity\SessionEnded;
use Anvildev\Multiplayer\Multiplayer;
use Anvildev\Multiplayer\Rooms\MemberPolicies;
use Anvildev\Multiplayer\Rooms\Memberships;
use Anvildev\Multiplayer\Rooms\RevokedUsers;
use Anvildev\Multiplayer\Rooms\Rooms;
use Anvildev\Multiplayer\Tests\Content;
use Anvildev\Multiplayer\Tests\RecordingRoomMessages;
use CraftCms\Cms\Activity\Models\ActivityEvent;
use CraftCms\Cms\Cms;
use CraftCms\Cms\Support\Facades\UserPermissions;
use CraftCms\Cms\User\Data\Permission;

// Moderation: a user with "Moderate live sessions" ends a session for everyone.

beforeEach(function () {
    $this->c = Content::make();
    $this->room = Rooms::name('entry', $this->c->entry->id, 1);
    $this->messages = RecordingRoomMessages::bind();
    $this->guard = Cms::config()->security->getAuthGuard();
});

it('has the permission "Moderate live sessions"', function () {
    $keys = UserPermissions::getAllPermissions()->flatMap(fn ($group) => $group->permissions)->map(fn (Permission $p) => $p->key);

    expect($keys)->toContain(Multiplayer::MODERATE_PERMISSION);
});

it('ends a session: the room gets the server message `ended` with the moderator', function () {
    $this->actingAs($this->c->admin, $this->guard);

    $this->postJson(actionUrl('rooms/end'), ['room' => $this->room])->assertOk();

    expect($this->messages->sent)->toBe([[$this->room, ['t' => 'ended', 'by' => Rooms::member($this->c->admin)]]]);
});

it("forgets the room's memberships at the end of a session: a later save of a past member is an outside change", function () {
    expect((new Rooms)->join($this->c->editor, 'entry', $this->c->entry->id, 1))->toBeArray()
        ->and((new Rooms)->join($this->c->editor, 'draft', $this->c->draft->draftId, 1))->toBeArray();
    $this->actingAs($this->c->admin, $this->guard);

    $this->postJson(actionUrl('rooms/end'), ['room' => $this->room])->assertOk();

    // The user's other rooms stay.
    expect(app(Memberships::class)->roomsOf($this->c->editor->id))->toBe([Rooms::name('draft', $this->c->draft->draftId, 1)]);
});

it('answers 403 to a co-editor without the moderate permission, and sends nothing', function () {
    $this->actingAs($this->c->editor, $this->guard);

    $this->postJson(actionUrl('rooms/end'), ['room' => $this->room])->assertForbidden();
    expect($this->messages->sent)->toBe([]);
});

it('lets a user with the moderate permission end a session, also without the co-edit permission', function () {
    $view = array_values(array_filter(Content::editorPermissions($this->c->section->uid, false), fn (string $p) => str_starts_with($p, 'view') || $p === 'accessCp' || str_starts_with($p, 'editSite')));
    UserPermissions::saveUserPermissions($this->c->viewer->id, [...$view, Multiplayer::MODERATE_PERMISSION]);
    UserPermissions::reset();
    $this->actingAs($this->c->viewer, $this->guard);

    $this->postJson(actionUrl('rooms/end'), ['room' => $this->room])->assertOk();
    expect($this->messages->sent)->toHaveCount(1);
});

it('answers 422 for a value that is not a room, and 404 for a room whose element does not exist', function () {
    $this->actingAs($this->c->admin, $this->guard);

    $this->postJson(actionUrl('rooms/end'), ['room' => 'nothing'])->assertStatus(422);
    $this->postJson(actionUrl('rooms/end'), ['room' => Rooms::name('entry', 999999, 1)])->assertNotFound();
    expect($this->messages->sent)->toBe([]);
});

it('answers 404 to a moderator who may not view the entry', function () {
    UserPermissions::saveUserPermissions($this->c->viewer->id, ['accessCp', Multiplayer::MODERATE_PERMISSION]);
    UserPermissions::reset();
    $this->actingAs($this->c->viewer, $this->guard);

    $this->postJson(actionUrl('rooms/end'), ['room' => $this->room])->assertNotFound();
    expect($this->messages->sent)->toBe([]);
});

it('answers 503 and writes no log entry when the message reaches no member', function () {
    $this->messages->delivers = false;
    $this->actingAs($this->c->admin, $this->guard);

    $this->postJson(actionUrl('rooms/end'), ['room' => $this->room])->assertStatus(503);
    expect(ActivityEvent::query()->where('eventType', SessionEnded::class)->count())->toBe(0);
});

it('writes the end into the activity log, with the moderator and the room', function () {
    $this->actingAs($this->c->admin, $this->guard);
    $this->postJson(actionUrl('rooms/end'), ['room' => $this->room])->assertOk();

    $event = ActivityEvent::query()->where('eventType', SessionEnded::class)->latest('id')->first();
    expect($event)->not->toBeNull()
        ->and($event->source)->toBe('multiplayer')
        ->and((int) $event->actorId)->toBe($this->c->admin->id)
        ->and($event->subjectId)->toBe($this->c->entry->uid)
        ->and($event->payload['data']['room'])->toBe($this->room);
});

it('tells the page if the user may moderate', function () {
    $this->actingAs($this->c->admin, $this->guard);
    expect($this->getJson(actionUrl('config'))->json('moderate'))->toBeTrue();

    $this->actingAs($this->c->editor, $this->guard);
    expect($this->getJson(actionUrl('config'))->json('moderate'))->toBeFalse();
});

describe('remove a member', function () {
    beforeEach(function () {
        $this->c->setEditorCoEdit(true);
        expect((new Rooms)->join($this->c->editor, Rooms::ENTRY, $this->c->entry->id, 1))->toBeArray();
        $this->actingAs($this->c->admin, $this->guard);
    });

    it('sends `removed` with the user and the moderator, and puts the user on the revoked list', function () {
        $this->postJson(actionUrl('rooms/remove'), ['room' => $this->room, 'userId' => $this->c->editor->id])->assertOk();

        expect($this->messages->sent)->toBe([[$this->room, ['t' => 'removed', 'userId' => $this->c->editor->id, 'by' => Rooms::member($this->c->admin)]]])
            ->and(app(RevokedUsers::class)->of($this->room))->toBe([$this->c->editor->id])
            // Members who join later drop the removed user's messages (rooms/keep).
            ->and(keepAnswer($this->c->admin, $this->room)[1]['revoked'])->toBe([$this->c->editor->id])
            ->and(app(Memberships::class)->roomsOf($this->c->editor->id))->not->toContain($this->room);
    });

    it('forgets the protected fields of the removed user\'s join', function () {
        expect(app(MemberPolicies::class)->of($this->room, $this->c->editor->id))->toBe([]);

        $this->postJson(actionUrl('rooms/remove'), ['room' => $this->room, 'userId' => $this->c->editor->id])->assertOk();

        expect(app(MemberPolicies::class)->of($this->room, $this->c->editor->id))->toBeNull();
    });

    it('refuses the removed user for the removal time (default 15 minutes), then lets them join again', function () {
        expect(Multiplayer::settings()->removalTime)->toBe(15);
        $this->postJson(actionUrl('rooms/remove'), ['room' => $this->room, 'userId' => $this->c->editor->id])->assertOk();

        expect((new Rooms)->join($this->c->editor, Rooms::ENTRY, $this->c->entry->id, 1))->toBeFalse()
            ->and(keepAnswer($this->c->editor, $this->room)[0])->toBe(403);
        // Other rooms stay open for the user.
        expect((new Rooms)->join($this->c->editor, Rooms::DRAFT, $this->c->draft->draftId, 1))->toBeArray();

        $this->travel(14)->minutes();
        expect((new Rooms)->join($this->c->editor, Rooms::ENTRY, $this->c->entry->id, 1))->toBeFalse();
        $this->travel(2)->minutes();
        expect((new Rooms)->join($this->c->editor, Rooms::ENTRY, $this->c->entry->id, 1))->toBeArray()
            ->and(app(RevokedUsers::class)->of($this->room))->toBe([]);
    });

    it('uses the removal time of the settings', function () {
        Multiplayer::settings()->removalTime = 1;
        $this->postJson(actionUrl('rooms/remove'), ['room' => $this->room, 'userId' => $this->c->editor->id])->assertOk();

        $this->travel(61)->seconds();
        expect((new Rooms)->join($this->c->editor, Rooms::ENTRY, $this->c->entry->id, 1))->toBeArray();
    });

    it('does not let the AccessWatcher end the removal early', function () {
        $this->postJson(actionUrl('rooms/remove'), ['room' => $this->room, 'userId' => $this->c->editor->id])->assertOk();
        app(RevokedUsers::class)->add($this->room, $this->c->editor->id);

        expect((new Rooms)->join($this->c->editor, Rooms::ENTRY, $this->c->entry->id, 1))->toBeFalse();
    });

    it('answers 403 without the moderate permission, and 422 for no user, the moderator or a user who is not in the room', function () {
        $this->postJson(actionUrl('rooms/remove'), ['room' => $this->room])->assertStatus(422);
        $this->postJson(actionUrl('rooms/remove'), ['room' => $this->room, 'userId' => $this->c->admin->id])->assertStatus(422);
        $this->postJson(actionUrl('rooms/remove'), ['room' => $this->room, 'userId' => $this->c->viewer->id])->assertStatus(422);

        $this->actingAs($this->c->editor, $this->guard);
        $this->postJson(actionUrl('rooms/remove'), ['room' => $this->room, 'userId' => $this->c->admin2->id])->assertForbidden();
        expect($this->messages->sent)->toBe([]);
    });

    it('writes the removal into the activity log, with the moderator, the room and the user', function () {
        $this->postJson(actionUrl('rooms/remove'), ['room' => $this->room, 'userId' => $this->c->editor->id])->assertOk();

        $event = ActivityEvent::query()->where('eventType', MemberRemoved::class)->latest('id')->first();
        expect($event)->not->toBeNull()
            ->and((int) $event->actorId)->toBe($this->c->admin->id)
            ->and($event->payload['data'])->toMatchArray(['room' => $this->room, 'userId' => $this->c->editor->id]);
    });

    it('lets only an admin remove an admin', function () {
        expect((new Rooms)->join($this->c->admin2, Rooms::ENTRY, $this->c->entry->id, 1))->toBeArray();
        UserPermissions::saveUserPermissions($this->c->editor->id, [...Content::editorPermissions($this->c->section->uid, true), Multiplayer::MODERATE_PERMISSION]);
        UserPermissions::reset();
        $this->actingAs($this->c->editor, $this->guard);

        $this->postJson(actionUrl('rooms/remove'), ['room' => $this->room, 'userId' => $this->c->admin2->id])->assertForbidden();
        expect($this->messages->sent)->toBe([]);
    });

    it('changes nothing and answers 503 when the message reaches no member', function () {
        $this->messages->delivers = false;

        $this->postJson(actionUrl('rooms/remove'), ['room' => $this->room, 'userId' => $this->c->editor->id])->assertStatus(503);
        expect(app(RevokedUsers::class)->of($this->room))->toBe([])
            ->and(app(Memberships::class)->roomsOf($this->c->editor->id))->toContain($this->room)
            ->and(ActivityEvent::query()->where('eventType', MemberRemoved::class)->count())->toBe(0);
    });

    it('tells the removed user\'s page who removed them, in the 403 of keep and of the relay', function () {
        $joined = relayCall($this->c->editor, 'join', ['room' => $this->room]);
        $this->actingAs($this->c->admin, $this->guard);
        $this->postJson(actionUrl('rooms/remove'), ['room' => $this->room, 'userId' => $this->c->editor->id])->assertOk();
        $removed = ['t' => 'removed', 'userId' => $this->c->editor->id, 'by' => Rooms::member($this->c->admin)];

        $this->actingAs($this->c->editor, $this->guard);
        $this->postJson(actionUrl('rooms/keep'), ['room' => $this->room])->assertForbidden()->assertExactJson(['server' => $removed]);
        $this->postJson(actionUrl('relay/sync'), ['room' => $this->room, 'conn' => $joined['conn'], 'cursor' => $joined['cursor'], 'messages' => []])
            ->assertForbidden()->assertExactJson(['server' => $removed]);
    });

    it('refuses a join when a removal comes while the join runs', function () {
        // The removal lands between the join rule's check and the record of the membership.
        $memberships = Mockery::mock(app(Memberships::class))->makePartial();
        $memberships->shouldReceive('record')->once()->andReturnUsing(function (int $userId, string $room) {
            app(RevokedUsers::class)->add($room, $userId, now()->addMinutes(15)->getTimestamp());
        });
        $memberships->shouldReceive('forget')->once()->with($this->c->editor->id, $this->room);
        app()->instance(Memberships::class, $memberships);

        expect((new Rooms)->join($this->c->editor, Rooms::ENTRY, $this->c->entry->id, 1))->toBeFalse();
    });
});

describe('end a claim', function () {
    beforeEach(function () {
        $this->claim = ['room' => $this->room, 'userId' => $this->c->editor->id, 'key' => 'fields.category', 'scope' => 'page', 'since' => 1700000000000];
        // The holder is a member of the room.
        $this->c->setEditorCoEdit(true);
        expect((new Rooms)->join($this->c->editor, Rooms::ENTRY, $this->c->entry->id, 1))->toBeArray();
    });

    it('ends a claim: the room gets the server message `claim-ended` with the moderator, the holder and the field', function () {
        $this->actingAs($this->c->admin, $this->guard);

        $this->postJson(actionUrl('rooms/end-claim'), $this->claim)->assertOk();

        expect($this->messages->sent)->toBe([[$this->room, [
            't' => 'claim-ended',
            'userId' => $this->c->editor->id,
            'k' => 'fields.category',
            'sc' => 'page',
            'since' => 1700000000000,
            'by' => Rooms::member($this->c->admin),
        ]]]);
    });

    it("forgets the room's memberships at the end of a session: a later save of a past member is an outside change", function () {
    expect((new Rooms)->join($this->c->editor, 'entry', $this->c->entry->id, 1))->toBeArray()
        ->and((new Rooms)->join($this->c->editor, 'draft', $this->c->draft->draftId, 1))->toBeArray();
    $this->actingAs($this->c->admin, $this->guard);

    $this->postJson(actionUrl('rooms/end'), ['room' => $this->room])->assertOk();

    // The user's other rooms stay.
    expect(app(Memberships::class)->roomsOf($this->c->editor->id))->toBe([Rooms::name('draft', $this->c->draft->draftId, 1)]);
});

it('answers 403 to a co-editor without the moderate permission, and sends nothing', function () {
        $this->actingAs($this->c->editor, $this->guard);

        $this->postJson(actionUrl('rooms/end-claim'), $this->claim)->assertForbidden();
        expect($this->messages->sent)->toBe([]);
    });

    it('answers 422 for a bad user, field key, scope or start, a user who is not in the room, and the moderator', function () {
        $this->actingAs($this->c->admin, $this->guard);

        $bads = [['userId' => 0], ['userId' => 'x'], ['userId' => null], ['userId' => $this->c->viewer->id], ['userId' => $this->c->admin->id],
            ['key' => ''], ['key' => ['a']], ['key' => str_repeat('a', 1001)], ['scope' => 'outside'], ['scope' => 'element:x'], ['since' => -1], ['since' => 'x']];
        foreach ($bads as $bad) {
            $this->postJson(actionUrl('rooms/end-claim'), [...$this->claim, ...$bad])->assertStatus(422);
        }
        $this->postJson(actionUrl('rooms/end-claim'), [...$this->claim, 'scope' => 'element:12', 'key' => 'element:12|fields.category'])->assertOk();
        expect($this->messages->sent)->toHaveCount(1);
    });

    it("answers 403 when a moderator who is not an admin ends an admin's claim", function () {
        (new Rooms)->join($this->c->admin2, Rooms::ENTRY, $this->c->entry->id, 1);
        UserPermissions::saveUserPermissions($this->c->editor->id, [...Content::editorPermissions($this->c->section->uid, true), Multiplayer::MODERATE_PERMISSION]);
        UserPermissions::reset();
        $this->actingAs($this->c->editor, $this->guard);

        $this->postJson(actionUrl('rooms/end-claim'), [...$this->claim, 'userId' => $this->c->admin2->id])->assertForbidden();
        expect($this->messages->sent)->toBe([]);
    });

    it('writes the end of a claim into the activity log', function () {
        $this->actingAs($this->c->admin, $this->guard);
        $this->postJson(actionUrl('rooms/end-claim'), $this->claim)->assertOk();

        $event = ActivityEvent::query()->where('eventType', ClaimEnded::class)->latest('id')->first();
        expect($event)->not->toBeNull()
            ->and((int) $event->actorId)->toBe($this->c->admin->id)
            ->and($event->payload['data'])->toMatchArray(['room' => $this->room, 'userId' => $this->c->editor->id, 'key' => 'fields.category', 'scope' => 'page']);
    });

    it('answers 503 and writes no log entry when the message reaches no member', function () {
        $this->messages->delivers = false;
        $this->actingAs($this->c->admin, $this->guard);

        $this->postJson(actionUrl('rooms/end-claim'), $this->claim)->assertStatus(503);
        expect(ActivityEvent::query()->where('eventType', ClaimEnded::class)->count())->toBe(0);
    });
});
