<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Http\ConfigController;
use Anvildev\Multiplayer\Http\Middleware\CoEditor;
use Anvildev\Multiplayer\Multiplayer;
use Anvildev\Multiplayer\Rooms\AccessWatcher;
use Anvildev\Multiplayer\Rooms\CoEditScope;
use Anvildev\Multiplayer\Rooms\Rooms;
use Anvildev\Multiplayer\Tests\Content;
use CraftCms\Cms\Cms;
use CraftCms\Cms\Element\Contracts\ElementInterface;
use CraftCms\Cms\Element\Events\ElementEditorPayloadResolving;
use CraftCms\Cms\Support\Facades\UserPermissions;
use CraftCms\Cms\User\Data\Permission;
use CraftCms\Cms\User\Elements\User;
use Illuminate\Http\Request;
use Illuminate\Http\Response;

// The watch role: a user who may view an element, but not save it, joins as a watcher.

beforeEach(function () {
    $this->c = Content::make();
    $this->room = Rooms::name('entry', $this->c->entry->id, 1);
    $this->c->setViewerWatch(true);
});

it('shows the watch permission', function () {
    $keys = UserPermissions::getAllPermissions()->flatMap(fn ($group) => $group->permissions)->map(fn (Permission $p) => $p->key)->all();

    expect($keys)->toContain(Multiplayer::WATCH_PERMISSION);
});

it('gives a user who may only view no room while the watch role is off (the default)', function () {
    expect(Multiplayer::settings()->watchRole)->toBeFalse()
        ->and((new Rooms)->join($this->c->viewer, Rooms::ENTRY, $this->c->entry->id, 1))->toBeFalse();
});

it('lets a viewer with the watch permission join as a watcher, with every field protected', function () {
    settingsWith(['watchRole' => true]);
    $member = (new Rooms)->join($this->c->viewer, Rooms::ENTRY, $this->c->entry->id, 1);

    expect($member)->toBeArray()
        ->and($member['role'])->toBe(Rooms::WATCH)
        ->and($member['protected'])->toBe(Rooms::WATCHER_PATHS)
        // A shared draft too.
        ->and((new Rooms)->join($this->c->viewer, Rooms::DRAFT, $this->c->draft->draftId, 1)['role'] ?? null)->toBe(Rooms::WATCH)
        // A watcher may not edit: the endpoints that write refuse.
        ->and((new Rooms)->editable($this->c->viewer, Rooms::ENTRY, $this->c->entry->id, 1))->toBeNull()
        // A member who may save keeps the role `edit`.
        ->and((new Rooms)->join($this->c->admin, Rooms::ENTRY, $this->c->entry->id, 1)['role'])->toBe(Rooms::EDIT);
});

it('needs the watch permission, and never watches a user account', function () {
    settingsWith(['watchRole' => true]);
    $this->c->setViewerWatch(false);
    expect((new Rooms)->join($this->c->viewer, Rooms::ENTRY, $this->c->entry->id, 1))->toBeFalse();

    $this->c->setViewerWatch(true);
    expect((new Rooms)->join($this->c->viewer, Rooms::USER, $this->c->admin->id, 1))->toBeFalse();
});

it('refuses document messages from a watcher on the relay, and passes its awareness', function () {
    settingsWith(['watchRole' => true]);
    $w = relayCall($this->c->viewer, 'join', ['room' => $this->room]);
    $a = relayCall($this->c->admin, 'join', ['room' => $this->room]);
    $sync = fn (array $messages) => fn () => relayCall($this->c->viewer, 'sync', ['room' => $this->room, 'conn' => $w['conn'], 'cursor' => $w['cursor'], 'messages' => $messages]);

    foreach (['upd', 'sync'] as $type) {
        expect($sync([['t' => $type, 'c' => 3, 'd' => 'forged']]))->toThrow(Symfony\Component\HttpKernel\Exception\HttpException::class);
    }
    $sync([['t' => 'aw', 'c' => 3, 's' => null, 'o' => ['page']], ['t' => 'hello', 'c' => 3, 'sv' => 'AA==', 'j' => 1]])();

    $r = relayCall($this->c->admin, 'sync', ['room' => $this->room, 'conn' => $a['conn'], 'cursor' => $a['cursor'], 'messages' => []]);
    expect(array_column($r['messages'], 't'))->toContain('aw')->toContain('hello')->not->toContain('upd')->not->toContain('sync')
        ->and(collect($r['members'])->firstWhere('id', $this->c->viewer->id)['role'] ?? null)->toBe(Rooms::WATCH);
});

it('starts a session for a watcher without the co-edit permission', function () {
    auth(Cms::config()->security->getAuthGuard())->setUser($this->c->viewer);
    settingsWith(['watchRole' => false, 'transport' => 'http']);
    expect(json_decode(app(ConfigController::class)()->getContent(), true)['denied'] ?? false)->toBeTrue();

    settingsWith(['watchRole' => true, 'transport' => 'http']);
    expect(json_decode(app(ConfigController::class)()->getContent(), true))->toMatchArray(['enabled' => true]);
});

it('tells the read-only edit page of a viewer that the viewer may watch', function () {
    auth(Cms::config()->security->getAuthGuard())->setUser($this->c->viewer);
    $payload = function (ElementInterface $element): array {
        $event = new ElementEditorPayloadResolving($element, [], 'main-form');
        CoEditScope::payload($event);

        return $event->data['multiplayer'] ?? [];
    };
    expect($payload($this->c->entry))->toBe(['inScope' => true]);

    settingsWith(['watchRole' => true]);
    expect($payload($this->c->entry))->toBe(['inScope' => true, 'watch' => true])
        ->and($payload($this->c->asset))->toBe(['watch' => true])
        // Nobody watches a user account: its page starts no session.
        ->and($payload($this->c->admin))->toBe([]);

    $this->c->setViewerWatch(false);
    expect($payload($this->c->entry))->toBe(['inScope' => true]);
});

it('keeps a watcher in the room, and takes out a watcher who loses the watch permission', function () {
    settingsWith(['watchRole' => true]);
    (new Rooms)->join($this->c->viewer, Rooms::ENTRY, $this->c->entry->id, 1);
    $watcher = app(AccessWatcher::class);

    $watcher->check($this->c->viewer->id);
    expect(app(Anvildev\Multiplayer\Rooms\RevokedUsers::class)->has($this->room, $this->c->viewer->id))->toBeFalse();

    $this->c->setViewerWatch(false);
    $watcher->check($this->c->viewer->id);
    expect(app(Anvildev\Multiplayer\Rooms\RevokedUsers::class)->has($this->room, $this->c->viewer->id))->toBeTrue();
});

it('lets a watcher through the actions that join a room, and not through the actions that write', function () {
    auth(Cms::config()->security->getAuthGuard())->setUser($this->c->viewer);
    $status = function (?string $watch): int {
        try {
            return (new CoEditor)->handle(Request::create('/', 'POST'), fn () => new Response('ok'), $watch)->getStatusCode();
        } catch (Symfony\Component\HttpKernel\Exception\HttpException $e) {
            return $e->getStatusCode();
        }
    };

    expect($status('watch'))->toBe(403);
    settingsWith(['watchRole' => true]);
    expect($status('watch'))->toBe(200)
        ->and($status(null))->toBe(403);
});

it('gives no watch role to a user who may save the entry: that user edits alone', function () {
    settingsWith(['watchRole' => true]);
    // The editor may save News entries, has no co-edit permission, and may watch.
    $uid = $this->c->section->uid;
    UserPermissions::saveUserPermissions($this->c->editor->id, [...Content::editorPermissions($uid, false), Multiplayer::WATCH_PERMISSION]);
    UserPermissions::reset();
    $editor = User::find()->id($this->c->editor->id)->one();

    expect((new Rooms)->join($editor, Rooms::ENTRY, $this->c->entry->id, 1))->toBeFalse();
});
