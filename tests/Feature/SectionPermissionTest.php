<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Multiplayer;
use Anvildev\Multiplayer\Rooms\AccessWatcher;
use Anvildev\Multiplayer\Rooms\CoEditScope;
use Anvildev\Multiplayer\Rooms\Memberships;
use Anvildev\Multiplayer\Rooms\RecentJoins;
use Anvildev\Multiplayer\Rooms\RevokedUsers;
use Anvildev\Multiplayer\Rooms\Rooms;
use Anvildev\Multiplayer\Tests\Content;
use Anvildev\Multiplayer\Tests\RecordingRoomMessages;
use CraftCms\Cms\Cms;
use CraftCms\Cms\Element\Events\ElementEditorPayloadResolving;
use CraftCms\Cms\Section\Data\Section;
use CraftCms\Cms\Support\Facades\UserPermissions;
use CraftCms\Cms\User\Data\Permission;

// The co-edit permission for each section.

beforeEach(function () {
    $this->c = Content::make();
    $this->sectionPermission = Multiplayer::sectionPermission($this->c->section->uid);
});

/** The editor's News permissions and the global co-edit permission, with or without the section permission. */
function editorWithSection(Content $c, bool $section): void
{
    $permissions = array_values(array_filter(
        Content::editorPermissions($c->section->uid, true),
        fn (string $p) => $section || strcasecmp($p, Multiplayer::sectionPermission($c->section->uid)) !== 0,
    ));
    UserPermissions::saveUserPermissions($c->editor->id, $permissions);
    UserPermissions::reset();
}

it('shows the co-edit permission with a nested permission for each section', function () {
    $permission = UserPermissions::getAllPermissions()
        ->flatMap(fn ($group) => $group->permissions)
        ->first(fn (Permission $p) => $p->key === Multiplayer::PERMISSION);

    expect($permission)->not->toBeNull()
        ->and($permission->nested->pluck('key')->all())->toContain($this->sectionPermission)
        ->and($permission->nested->pluck('label')->implode(' '))->toContain('News');
});

it('lets an editor join the entries of a section only with its co-edit permission', function () {
    $c = $this->c;
    editorWithSection($c, false);
    expect((new Rooms)->join($c->editor, Rooms::ENTRY, $c->entry->id, 1))->toBeFalse()
        ->and((new Rooms)->join($c->editor, Rooms::DRAFT, $c->draft->draftId, 1))->toBeFalse()
        // A nested entry belongs to the section of its owner entry.
        ->and((new Rooms)->join($c->editor, Rooms::ENTRY, $c->cardIds[0], 1))->toBeFalse()
        // Admins have every permission.
        ->and((new Rooms)->join($c->admin, Rooms::ENTRY, $c->entry->id, 1))->toBeArray();

    editorWithSection($c, true);
    expect((new Rooms)->join($c->editor, Rooms::ENTRY, $c->entry->id, 1))->toBeArray()
        ->and((new Rooms)->join($c->editor, Rooms::ENTRY, $c->cardIds[0], 1))->toBeArray();
});

it('needs no section permission for a user account', function () {
    $c = $this->c;
    editorWithSection($c, false);

    expect((new Rooms)->join($c->editor, Rooms::USER, $c->editor->id, 1))->toBeArray();
});

it('tells the edit page that the user has no co-edit permission for the section', function () {
    $c = $this->c;
    $this->actingAs($c->editor, Cms::config()->security->getAuthGuard());

    editorWithSection($c, false);
    $event = new ElementEditorPayloadResolving($c->entry, [], 'main-form');
    CoEditScope::payload($event);
    expect($event->data['multiplayer'])->toBe(['inScope' => true, 'denied' => 'section']);

    editorWithSection($c, true);
    $event = new ElementEditorPayloadResolving($c->entry, [], 'main-form');
    CoEditScope::payload($event);
    expect($event->data['multiplayer'])->toBe(['inScope' => true]);
});

it('revokes a member whose section permission is removed during a session', function () {
    $c = $this->c;
    editorWithSection($c, true);
    $room = Rooms::name('entry', $c->entry->id, 1);
    expect((new Rooms)->join($c->editor, Rooms::ENTRY, $c->entry->id, 1))->toBeArray();

    editorWithSection($c, false);
    $messages = new RecordingRoomMessages;
    (new AccessWatcher(new Rooms, app(Memberships::class), $messages, app(RevokedUsers::class), app(RecentJoins::class)))->check($c->editor->id);

    expect($messages->sent)->toBe([[$room, ['t' => 'revoked', 'userId' => $c->editor->id]]]);
});
