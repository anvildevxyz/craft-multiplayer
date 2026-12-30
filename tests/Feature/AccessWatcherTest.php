<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Multiplayer;
use Anvildev\Multiplayer\Rooms\AccessWatcher;
use Anvildev\Multiplayer\Rooms\Memberships;
use Anvildev\Multiplayer\Rooms\RecentJoins;
use Anvildev\Multiplayer\Rooms\RevokedUsers;
use Anvildev\Multiplayer\Rooms\RoomMessages;
use Anvildev\Multiplayer\Rooms\Rooms;
use Anvildev\Multiplayer\Tests\Content;
use Anvildev\Multiplayer\Tests\RecordingRoomMessages;
use CraftCms\Cms\Auth\Impersonation;
use CraftCms\Cms\Cms;
use CraftCms\Cms\Database\Table;
use CraftCms\Cms\Entry\Data\EntryType;
use CraftCms\Cms\Entry\Elements\Entry;
use CraftCms\Cms\Entry\Events\EntryMovedToSection;
use CraftCms\Cms\Plugin\Plugins;
use CraftCms\Cms\Support\Facades\EntryTypes;
use CraftCms\Cms\Support\Facades\Sections;
use CraftCms\Cms\Support\Facades\Elements;
use CraftCms\Cms\Support\Facades\Sites;
use CraftCms\Cms\Support\Facades\UserGroups;
use CraftCms\Cms\Support\Facades\UserPermissions;
use CraftCms\Cms\Support\Facades\Users;
use CraftCms\Cms\User\Data\UserGroup;
use CraftCms\Cms\User\Elements\User;
use CraftCms\Cms\User\Events\UserLocked;
use Illuminate\Support\Defer\DeferredCallback;
use Illuminate\Support\Defer\DeferredCallbackCollection;
use Illuminate\Support\Facades\DB;
use Symfony\Component\HttpKernel\Exception\HttpException;

// The access checks after a change of a user's rights (AccessWatcher).

/** A user group whose users may co-edit the News entries. */
function coEditGroup(Content $c, string $handle): UserGroup
{
    $group = new UserGroup(['name' => $handle, 'handle' => $handle]);
    UserGroups::saveGroup($group) || throw new RuntimeException('group');
    $uid = $c->section->uid;
    $permissions = ['accessCp', Multiplayer::PERMISSION, Multiplayer::sectionPermission($c->section->uid), 'editSite:'.Sites::getPrimarySite()->uid];
    foreach (['viewEntries', 'viewPeerEntries', 'viewPeerEntryDrafts', 'createEntries', 'saveEntries', 'savePeerEntries', 'savePeerEntryDrafts'] as $p) {
        $permissions[] = "$p:$uid";
    }
    UserPermissions::saveGroupPermissions($group->id, $permissions);

    return $group;
}

/** A new user with no permissions of their own, in the groups. */
function groupedUser(string $username, array $groupIds): User
{
    $user = new User;
    $user->username = $username;
    $user->email = "$username@example.com";
    $user->active = true;
    Elements::saveElement($user) || throw new RuntimeException('user');
    Users::assignUserToGroups($user->id, $groupIds);

    return $user;
}

/** Runs the deferred checks of AccessWatcher, with a RoomMessages that keeps the messages. */
function deferredMessages(callable $change, ?Closure $when = null): array
{
    // Drop the checks of the setup: they would run first, with the real RoomMessages.
    app(DeferredCallbackCollection::class)->invokeWhen(fn () => false);
    $messages = RecordingRoomMessages::bind();
    $change();
    app(DeferredCallbackCollection::class)->invokeWhen($when);

    return $messages->sent;
}

it('revokes a member whose group no longer gives access, after Craft computed their permissions', function () {
    $c = Content::make();
    $group = coEditGroup($c, 'coEditors');
    $user = groupedUser('grouped', [$group->id]);

    // The join computes the user's permissions: Craft keeps them for the rest of the request.
    $room = Rooms::name('entry', $c->entry->id, 1);
    expect((new Rooms)->join($user, 'entry', $c->entry->id, 1))->toBeArray()
        ->and(app(Memberships::class)->roomsOf($user->id))->toContain($room);

    // The same request takes the user out of the group (no saveUserPermissions call follows).
    Users::assignUserToGroups($user->id, []);
    $messages = new RecordingRoomMessages;
    (new AccessWatcher(new Rooms, app(Memberships::class), $messages, app(RevokedUsers::class), app(RecentJoins::class)))->check($user->id);

    expect($messages->sent)->toBe([[$room, ['t' => 'revoked', 'userId' => $user->id]]]);
});

it('puts a user on the revoked list before it forgets their membership: a join at the same moment is refused', function () {
    $c = Content::make();
    $room = Rooms::name('entry', $c->entry->id, 1);
    expect((new Rooms)->join($c->editor, 'entry', $c->entry->id, 1))->toBeArray();
    $c->setEditorCoEdit(false);
    $memberships = new class(Multiplayer::cache()) extends Memberships
    {
        public ?bool $revokedAtForget = null;

        public function forget(int $userId, string $room): void
        {
            $this->revokedAtForget = app(RevokedUsers::class)->has($room, $userId);
            parent::forget($userId, $room);
        }
    };

    (new AccessWatcher(new Rooms, $memberships, new RecordingRoomMessages, app(RevokedUsers::class), app(RecentJoins::class)))->check($c->editor->id);

    expect($memberships->revokedAtForget)->toBeTrue();
});

it('revokes the members of a deleted group, but not a user who keeps access through another group', function () {
    $c = Content::make();
    $group = coEditGroup($c, 'coEditors');
    $other = coEditGroup($c, 'otherEditors');
    $user = groupedUser('grouped', [$group->id]);
    $kept = groupedUser('kept', [$group->id, $other->id]);
    $room = Rooms::name('entry', $c->entry->id, 1);
    expect((new Rooms)->join($user, 'entry', $c->entry->id, 1))->toBeArray()
        ->and((new Rooms)->join($kept, 'entry', $c->entry->id, 1))->toBeArray();

    $sent = deferredMessages(fn () => UserGroups::deleteGroupById($group->id));

    expect($sent)->toContain([$room, ['t' => 'revoked', 'userId' => $user->id]])
        ->and($sent)->not->toContain([$room, ['t' => 'revoked', 'userId' => $kept->id]])
        ->and(app(RevokedUsers::class)->of($room))->toBe([$user->id]);
});

it('revokes a deleted user in each room they joined', function () {
    $c = Content::make();
    $entryRoom = Rooms::name('entry', $c->entry->id, 1);
    $draftRoom = Rooms::name('draft', $c->draft->draftId, 1);
    expect((new Rooms)->join($c->editor, 'entry', $c->entry->id, 1))->toBeArray()
        ->and((new Rooms)->join($c->editor, 'draft', $c->draft->draftId, 1))->toBeArray()
        ->and((new Rooms)->join($c->admin2, 'entry', $c->entry->id, 1))->toBeArray();

    $sent = deferredMessages(fn () => Elements::deleteElement($c->editor));

    expect($sent)->toContain([$entryRoom, ['t' => 'revoked', 'userId' => $c->editor->id]], [$draftRoom, ['t' => 'revoked', 'userId' => $c->editor->id]])
        ->and($sent)->not->toContain([$entryRoom, ['t' => 'revoked', 'userId' => $c->admin2->id]]);
});

it('revokes also when the request fails after the change is stored', function () {
    $c = Content::make();
    $room = Rooms::name('entry', $c->entry->id, 1);
    expect((new Rooms)->join($c->editor, 'entry', $c->entry->id, 1))->toBeArray();

    // A response of 400 or more runs only the deferred callbacks with `always`.
    $sent = deferredMessages(fn () => $c->setEditorCoEdit(false), fn (DeferredCallback $callback) => $callback->always);

    expect($sent)->toContain([$room, ['t' => 'revoked', 'userId' => $c->editor->id]]);
});

// The listeners, from the real Craft events.

it('revokes the editor in each room they joined when their co-edit permission is removed', function () {
    $c = Content::make();
    $entryRoom = Rooms::name('entry', $c->entry->id, 1);
    $draftRoom = Rooms::name('draft', $c->draft->draftId, 1);
    expect((new Rooms)->join($c->editor, 'entry', $c->entry->id, 1))->toBeArray()
        ->and((new Rooms)->join($c->editor, 'draft', $c->draft->draftId, 1))->toBeArray()
        ->and((new Rooms)->join($c->admin2, 'entry', $c->entry->id, 1))->toBeArray();

    $sent = deferredMessages(fn () => $c->setEditorCoEdit(false));

    expect($sent)->toEqualCanonicalizing([
        [$entryRoom, ['t' => 'revoked', 'userId' => $c->editor->id]],
        [$draftRoom, ['t' => 'revoked', 'userId' => $c->editor->id]],
    ]);
});

it('revokes only the group members in rooms who lost access when a group loses a permission', function () {
    $c = Content::make();
    $group = coEditGroup($c, 'coEditors');
    $other = coEditGroup($c, 'otherEditors');
    $lost = groupedUser('lost', [$group->id]);
    $kept = groupedUser('kept', [$group->id, $other->id]);
    groupedUser('notInRoom', [$group->id]);
    $room = Rooms::name('entry', $c->entry->id, 1);
    expect((new Rooms)->join($lost, 'entry', $c->entry->id, 1))->toBeArray()
        ->and((new Rooms)->join($kept, 'entry', $c->entry->id, 1))->toBeArray();

    $permissions = UserPermissions::getPermissionsByGroupId($group->id)->reject(fn (string $p) => strcasecmp($p, Multiplayer::PERMISSION) === 0)->values()->all();
    $sent = deferredMessages(fn () => UserPermissions::saveGroupPermissions($group->id, $permissions));

    expect($sent)->toBe([[$room, ['t' => 'revoked', 'userId' => $lost->id]]])
        ->and(app(RevokedUsers::class)->of($room))->toBe([$lost->id]);
});

it('revokes a suspended member in all their rooms', function () {
    $c = Content::make();
    $entryRoom = Rooms::name('entry', $c->entry->id, 1);
    $draftRoom = Rooms::name('draft', $c->draft->draftId, 1);
    expect((new Rooms)->join($c->editor, 'entry', $c->entry->id, 1))->toBeArray()
        ->and((new Rooms)->join($c->editor, 'draft', $c->draft->draftId, 1))->toBeArray();

    $sent = deferredMessages(fn () => Users::suspendUser($c->editor));

    expect($sent)->toEqualCanonicalizing([
        [$entryRoom, ['t' => 'revoked', 'userId' => $c->editor->id]],
        [$draftRoom, ['t' => 'revoked', 'userId' => $c->editor->id]],
    ])
        ->and(app(RevokedUsers::class)->of($entryRoom))->toBe([$c->editor->id])
        ->and(app(RevokedUsers::class)->of($draftRoom))->toBe([$c->editor->id]);
});

// A change of the settings or of the co-edit scope: every member of the rooms is checked.

it('revokes the members of the rooms that a save of the plugin settings closes', function (array $settings, bool $entry, bool $draft) {
    $c = Content::make();
    $entryRoom = Rooms::name('entry', $c->entry->id, 1);
    $draftRoom = Rooms::name('draft', $c->draft->draftId, 1);
    expect((new Rooms)->join($c->editor, 'entry', $c->entry->id, 1))->toBeArray()
        ->and((new Rooms)->join($c->admin2, 'entry', $c->entry->id, 1))->toBeArray()
        ->and((new Rooms)->join($c->editor, 'draft', $c->draft->draftId, 1))->toBeArray();

    $sent = deferredMessages(fn () => expect(app(Plugins::class)->savePluginSettings(Multiplayer::getInstance(), $settings))->toBeTrue());

    expect($sent)->toEqualCanonicalizing([
        ...($entry ? [[$entryRoom, ['t' => 'revoked', 'userId' => $c->editor->id]], [$entryRoom, ['t' => 'revoked', 'userId' => $c->admin2->id]]] : []),
        ...($draft ? [[$draftRoom, ['t' => 'revoked', 'userId' => $c->editor->id]]] : []),
    ])
        ->and(app(Memberships::class)->has($c->editor->id, $entryRoom))->toBe(! $entry)
        ->and(app(Memberships::class)->has($c->editor->id, $draftRoom))->toBe(! $draft);
})->with([
    'live entries off' => [['liveEntries' => false], true, false],
    'shared drafts off' => [['drafts' => false], false, true],
    'the transport off' => [['transport' => 'off'], true, true],
    'no section in the co-edit scope' => [['sections' => ''], true, true],
    'a setting that closes no room' => [['softLocks' => true], false, false],
]);

it('does not revoke a user who left the room before the settings changed', function () {
    $c = Content::make();
    $room = Rooms::name('entry', $c->entry->id, 1);
    expect((new Rooms)->join($c->editor, 'entry', $c->entry->id, 1))->toBeArray();
    // A moderator's end of the session, or an expel, ends the membership; the recent join stays.
    app(Memberships::class)->forget($c->editor->id, $room);

    expect(deferredMessages(fn () => app(Plugins::class)->savePluginSettings(Multiplayer::getInstance(), ['liveEntries' => false])))->toBe([]);
});

it('revokes the members of an entry that moves out of the co-edit scope: another entry type, another section', function () {
    $c = Content::make();
    $article = $c->entry->getType();
    $note = new EntryType(['name' => 'Note', 'handle' => 'note']);
    EntryTypes::saveEntryType($note) || throw new RuntimeException('entry type');
    $c->section->setEntryTypes([$article, $note]);
    Sections::saveSection($c->section) || throw new RuntimeException('section');
    settingsWith(['entryTypes' => [$article->uid]]);
    $entryRoom = Rooms::name('entry', $c->entry->id, 1);
    expect((new Rooms)->join($c->editor, 'entry', $c->entry->id, 1))->toBeArray()
        ->and((new Rooms)->join($c->admin2, 'entry', $c->entry->id, 1))->toBeArray()
        // The shared draft keeps its entry type, and its room.
        ->and((new Rooms)->join($c->editor, 'draft', $c->draft->draftId, 1))->toBeArray();

    $sent = deferredMessages(function () use ($c, $note): void {
        $entry = Entry::find()->id($c->entry->id)->status(null)->one();
        $entry->typeId = $note->id;
        Elements::saveElement($entry) || throw new RuntimeException('entry');
    });

    expect(array_values(array_filter($sent, fn (array $message) => $message[1]['t'] === 'revoked')))->toEqualCanonicalizing([
        [$entryRoom, ['t' => 'revoked', 'userId' => $c->editor->id]],
        [$entryRoom, ['t' => 'revoked', 'userId' => $c->admin2->id]],
    ]);

    // A save that keeps the entry type checks nobody.
    settingsWith(['entryTypes' => '*', 'sections' => '']);
    expect((new Rooms)->access($c->admin, 'draft', $c->draft->draftId, 1))->toBeNull();
    $sent = deferredMessages(function () use ($c): void {
        $entry = Entry::find()->id($c->entry->id)->status(null)->one();
        $entry->title = 'Other title';
        Elements::saveElement($entry) || throw new RuntimeException('entry');
    });
    expect(array_filter($sent, fn (array $message) => $message[1]['t'] === 'revoked'))->toBe([]);

    // Craft moved the entry to another section.
    $draft = Entry::find()->draftId($c->draft->draftId)->status(null)->one();
    $sent = deferredMessages(fn () => event(new EntryMovedToSection($draft, $c->section)));
    expect($sent)->toBe([[Rooms::name('draft', $c->draft->draftId, 1), ['t' => 'revoked', 'userId' => $c->editor->id]]]);
});

it('sends a revoke to the WebSocket also when the transport setting has no WebSocket now', function () {
    $sent = new class implements Illuminate\Contracts\Broadcasting\Broadcaster
    {
        public array $events = [];

        public function auth($request) {}

        public function validAuthenticationResponse($request, $result) {}

        public function broadcast(array $channels, $event, array $payload = []): void
        {
            $this->events[] = [$channels, $payload['t']];
        }
    };
    Illuminate\Support\Facades\Broadcast::extend('pusher', fn () => $sent);
    config(['broadcasting.default' => 'revoke-test', 'broadcasting.connections.revoke-test' => ['driver' => 'pusher', 'key' => 'k']]);
    Illuminate\Support\Facades\Broadcast::purge('revoke-test');
    settingsWith(['transport' => 'off']);

    (new RoomMessages)->send('multiplayer.entry.1.1', ['t' => 'saved']);
    (new RoomMessages)->send('multiplayer.entry.1.1', ['t' => 'revoked', 'userId' => 1]);

    expect($sent->events)->toBe([[['presence-multiplayer.entry.1.1'], 'revoked']]);
});

it('sends nothing for a change that keeps access', function (Closure $change) {
    $c = Content::make();
    $group = coEditGroup($c, 'coEditors');
    $user = groupedUser('grouped', [$group->id]);
    expect((new Rooms)->join($c->editor, 'entry', $c->entry->id, 1))->toBeArray()
        ->and((new Rooms)->join($user, 'entry', $c->entry->id, 1))->toBeArray();

    expect(deferredMessages(fn () => $change($c, $group, $user)))->toBe([]);
})->with([
    'a new permission for the editor' => [fn (Content $c) => UserPermissions::saveUserPermissions($c->editor->id, [...Content::editorPermissions($c->section->uid, true), 'utility:updates'])],
    'a new permission for the group' => [fn (Content $c, UserGroup $group) => UserPermissions::saveGroupPermissions($group->id, [...UserPermissions::getPermissionsByGroupId($group->id)->all(), 'utility:updates'])],
    'one more group for the user' => [fn (Content $c, UserGroup $group, User $user) => Users::assignUserToGroups($user->id, [$group->id, coEditGroup($c, 'more')->id])],
]);

// Craft's rule for the user status: AuthenticateCraftSession signs out users who are deactivated,
// suspended or pending, and keeps locked users signed in.

it('keeps a locked member in the room: a lock is not a revoke', function () {
    $c = Content::make();
    $room = Rooms::name('entry', $c->entry->id, 1);
    expect((new Rooms)->join($c->editor, 'entry', $c->entry->id, 1))->toBeArray();

    // What Craft does after too many failed logins (Users::handleInvalidLogin()).
    $sent = deferredMessages(function () use ($c): void {
        DB::table(Table::USERS)->where('id', $c->editor->id)->update(['locked' => true, 'lockoutDate' => now()]);
        $c->editor->locked = true;
        event(new UserLocked($c->editor));
    });

    $locked = User::find()->id($c->editor->id)->status(null)->one();
    expect($sent)->toBe([])
        ->and(app(RevokedUsers::class)->of($room))->toBe([])
        ->and($locked->locked)->toBeTrue()
        ->and((new Rooms)->editable($locked, 'entry', $c->entry->id, 1))->not->toBeNull();
});

it('refuses a suspended member again after the revoke: keep and relay join, and the revoke stays', function () {
    $c = Content::make();
    $room = Rooms::name('entry', $c->entry->id, 1);
    expect((new Rooms)->join($c->editor, 'entry', $c->entry->id, 1))->toBeArray();
    deferredMessages(fn () => Users::suspendUser($c->editor));
    expect(app(RevokedUsers::class)->of($room))->toBe([$c->editor->id]);

    $suspended = User::find()->id($c->editor->id)->status(null)->one();
    expect(keepAnswer($suspended, $room)[0])->toBe(403)
        ->and(fn () => relayCall($suspended, 'join', ['room' => $room]))->toThrow(HttpException::class)
        ->and(app(RevokedUsers::class)->of($room))->toBe([$c->editor->id]);
});

it('refuses a user who is not active', function (Closure $status) {
    $c = Content::make();
    $status($c->editor);

    $user = User::find()->id($c->editor->id)->status(null)->one();
    expect($user->getStatus())->not->toBe(User::STATUS_ACTIVE)
        ->and((new Rooms)->editable($user, 'entry', $c->entry->id, 1))->toBeNull();
})->with([
    'deactivated' => [fn (User $user) => Users::deactivateUser($user)],
    'pending' => [fn (User $user) => DB::table(Table::USERS)->where('id', $user->id)->update(['pending' => true, 'active' => false])],
]);

it('lets an admin impersonate a user who is not active, as Craft does', function () {
    $c = Content::make();
    Users::suspendUser($c->editor);
    $suspended = User::find()->id($c->editor->id)->status(null)->one();
    auth(Cms::config()->security->getAuthGuard())->setUser($suspended);

    expect((new Rooms)->editable($suspended, 'entry', $c->entry->id, 1))->toBeNull();
    app(Impersonation::class)->setImpersonatorId($c->admin->id);
    expect((new Rooms)->editable($suspended, 'entry', $c->entry->id, 1))->not->toBeNull();
});

it("keeps an impersonated user who is not active when another user's change runs the checks", function () {
    $c = Content::make();
    $group = coEditGroup($c, 'coEditors');
    $user = groupedUser('impersonated', [$group->id]);
    $room = Rooms::name('entry', $c->entry->id, 1);
    DB::table(Table::USERS)->where('id', $user->id)->update(['suspended' => true]);
    $suspended = User::find()->id($user->id)->status(null)->one();
    auth(Cms::config()->security->getAuthGuard())->setUser($suspended);
    app(Impersonation::class)->setImpersonatorId($c->admin->id);
    expect((new Rooms)->join($suspended, 'entry', $c->entry->id, 1))->toBeArray();

    // An admin saves the group's permissions: the check runs in the admin's request.
    auth(Cms::config()->security->getAuthGuard())->setUser($c->admin);
    $sent = deferredMessages(fn () => UserPermissions::saveGroupPermissions($group->id, [...UserPermissions::getPermissionsByGroupId($group->id)->all(), 'utility:updates']));

    expect($sent)->toBe([])
        ->and(app(RevokedUsers::class)->of($room))->toBe([]);
});
