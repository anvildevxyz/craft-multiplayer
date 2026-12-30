<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Multiplayer;
use Anvildev\Multiplayer\Rooms\ActiveRooms;
use Anvildev\Multiplayer\Rooms\Rooms;
use Anvildev\Multiplayer\Tests\Content;
use CraftCms\Cms\Field\Matrix;
use CraftCms\Cms\FieldLayout\LayoutElements\TitleField;
use CraftCms\Cms\Support\Facades\Drafts;

// The join rules of the co-editing rooms.

beforeEach(function () {
    $this->c = Content::make();
    $this->rooms = new Rooms;
});

it('parses room names', function () {
    expect(Rooms::parse('presence-multiplayer.entry.12.1'))->toBe(['entry', 12, 1])
        ->and(Rooms::parse('multiplayer.draft.4.1'))->toBe(['draft', 4, 1])
        ->and(Rooms::parse('presence-multiplayer.asset.16.1'))->toBe(['asset', 16, 1])
        ->and(Rooms::parse('multiplayer.user.5.1'))->toBe(['user', 5, 1])
        ->and(Rooms::parse('multiplayer.entry.0.1'))->toBeNull()
        ->and(Rooms::parse('multiplayer.page.12.1'))->toBeNull()
        ->and(Rooms::parse('multiplayer.entry.12.1.2'))->toBeNull();
});

it('finds the room of a saved canonical element from the table of kinds', function () {
    $entry = $this->c->entry;

    expect(Rooms::kindOf($entry)?->name)->toBe('entry')
        ->and(Rooms::roomOf(Rooms::kindOf($entry), $entry))->toBe("multiplayer.entry.{$entry->id}.1")
        ->and(Rooms::kindOf($this->c->admin)?->name)->toBe('user')
        ->and(Rooms::roomOf(Rooms::kindOf($this->c->admin), $this->c->admin))->toBe("multiplayer.user.{$this->c->admin->id}.1");
});

it('refuses a user room in another site than the fixed one', function () {
    $id = $this->c->admin->id;

    expect($this->rooms->join($this->c->admin, 'user', $id, 1))->toBeArray()
        ->and($this->rooms->join($this->c->admin, 'user', $id, 2))->toBeFalse();
});

it('lets admins join the live entry, and refuses the viewer and guests', function () {
    $id = $this->c->entry->id;

    expect($this->rooms->join($this->c->admin, 'entry', $id, 1))->toBeArray()
        ->and($this->rooms->join($this->c->admin2, 'entry', $id, 1))->toBeArray()
        ->and($this->rooms->join($this->c->viewer, 'entry', $id, 1))->toBeFalse()
        ->and($this->rooms->join(null, 'entry', $id, 1))->toBeFalse();
});

it('refuses a draft ID, an unknown ID and an unknown site in the entry room', function () {
    expect($this->rooms->join($this->c->admin, 'entry', $this->c->draft->id, 1))->toBeFalse()
        ->and($this->rooms->join($this->c->admin, 'entry', 999999, 1))->toBeFalse()
        ->and($this->rooms->join($this->c->admin, 'entry', $this->c->entry->id, 999))->toBeFalse();
});

it('lets an admin join the shared draft, and refuses the viewer and unknown room kinds', function () {
    expect($this->rooms->join($this->c->admin, 'draft', $this->c->draft->draftId, 1))->toBeArray()
        ->and($this->rooms->join($this->c->viewer, 'draft', $this->c->draft->draftId, 1))->toBeFalse()
        ->and($this->rooms->join($this->c->admin, 'page', $this->c->entry->id, 1))->toBeFalse();
});

it('never makes a provisional draft a draft room', function () {
    $provisional = Drafts::createDraft($this->c->entry, $this->c->admin2->id, provisional: true);

    expect($this->rooms->join($this->c->admin, 'draft', $provisional->draftId, 1))->toBeFalse();
});

it('needs the co-edit permission for an editor who may save the entry', function () {
    $this->c->setEditorCoEdit(false);
    expect($this->rooms->join($this->c->editor, 'entry', $this->c->entry->id, 1))->toBeFalse();

    $this->c->setEditorCoEdit(true);
    expect($this->rooms->join($this->c->editor, 'entry', $this->c->entry->id, 1))->toBeArray();
});

it('lets an editor join when a field is read-only for them', function () {
    $this->c->entry->getFieldLayout()->getCustomFieldElements()[0]->setEditCondition(ADMINS_ONLY);

    expect($this->rooms->join($this->c->editor, 'entry', $this->c->entry->id, 1))->toBeArray()
        ->and($this->rooms->join($this->c->admin, 'entry', $this->c->entry->id, 1))->toBeArray();
});

it('lets an editor join when a field inside a Matrix entry type is read-only for them', function () {
    $nested = null;
    foreach ($this->c->entry->getFieldLayout()->getCustomFields() as $field) {
        if ($field instanceof Matrix) {
            foreach ($field->getFieldLayoutProviders() as $provider) {
                $nested ??= $provider->getFieldLayout()?->getCustomFieldElements()[0] ?? null;
            }
        }
    }
    expect($nested)->not->toBeNull();

    $nested->setEditCondition(ADMINS_ONLY);
    expect($this->rooms->join($this->c->editor, 'entry', $this->c->entry->id, 1))->toBeArray()
        ->and($this->rooms->join($this->c->admin, 'entry', $this->c->entry->id, 1))->toBeArray();
});

it('applies the rules to asset rooms', function () {
    $id = $this->c->asset->id;

    expect($this->rooms->join($this->c->admin, 'asset', $id, 1))->toBeArray()
        ->and($this->rooms->join($this->c->viewer, 'asset', $id, 1))->toBeFalse()
        ->and($this->rooms->join($this->c->admin, 'asset', $id, 999))->toBeFalse();
});

it('applies the rules to user account rooms', function () {
    $editor = $this->c->editor;

    expect($this->rooms->join($this->c->admin, 'user', $editor->id, 1))->toBeArray()
        ->and($this->rooms->join($editor, 'user', $editor->id, 1))->toBeArray()
        ->and($this->rooms->join($editor, 'user', $this->c->admin->id, 1))->toBeFalse()
        ->and($this->rooms->join($this->c->admin, 'user', $editor->id, 2))->toBeFalse()
        ->and($this->rooms->join($this->c->admin, 'user', $this->c->entry->id, 1))->toBeFalse();
});

it('lets only user administrators join another user\'s room, and only admins an admin\'s room', function () {
    $editor = $this->c->editor;
    $viewer = $this->c->viewer;
    $base = CraftCms\Cms\Support\Facades\UserPermissions::getPermissionsByUserId($editor->id)->all();
    $grant = fn (array $extra) => CraftCms\Cms\Support\Facades\UserPermissions::saveUserPermissions($editor->id, [...$base, ...$extra]);

    // editUsers lets the editor save other accounts, but not change their email or password.
    // Craft drops a permission without its parent: editUsers needs viewUsers.
    $grant(['viewUsers', 'editUsers']);
    expect($this->rooms->join($editor, 'user', $viewer->id, 1))->toBeFalse()
        ->and($this->rooms->join($editor, 'user', $editor->id, 1))->toBeArray();

    $grant(['viewUsers', 'editUsers', 'administrateUsers']);
    expect($this->rooms->join($editor, 'user', $viewer->id, 1))->toBeArray()
        ->and($this->rooms->join($editor, 'user', $this->c->admin2->id, 1))->toBeFalse()
        ->and($this->rooms->join($this->c->admin, 'user', $this->c->admin2->id, 1))->toBeArray();
});

it('refuses everyone in a room kind that the settings turn off', function () {
    $settings = Multiplayer::settings();
    $c = $this->c;

    $settings->liveEntries = false;
    expect($this->rooms->join($c->admin, 'entry', $c->entry->id, 1))->toBeFalse()
        ->and($this->rooms->join($c->admin, 'draft', $c->draft->draftId, 1))->toBeArray();

    $settings->liveEntries = true;
    $settings->assets = false;
    $settings->users = false;
    expect($this->rooms->join($c->admin, 'asset', $c->asset->id, 1))->toBeFalse()
        ->and($this->rooms->join($c->admin, 'user', $c->editor->id, 1))->toBeFalse()
        ->and($this->rooms->join($c->admin, 'entry', $c->entry->id, 1))->toBeArray();

    $settings->transport = 'off';
    expect($this->rooms->join($c->admin, 'draft', $c->draft->draftId, 1))->toBeFalse();
});

it('names a member with the full name, or with the username of a user without a full name', function () {
    $user = $this->c->editor;
    expect(Rooms::member($user))->toBe(['id' => $user->id, 'name' => 'editor', 'short' => 'editor']);

    $user->fullName = 'Anna Keller';
    Elements::saveElement($user) || throw new RuntimeException('user');
    $user = \CraftCms\Cms\User\Elements\User::find()->id($user->id)->status(null)->one();

    // Not the first name only: two members with the same first name stay apart.
    expect(Rooms::member($user)['name'])->toBe('Anna Keller')
        // The name tag of a caret shows the first name.
        ->and(Rooms::member($user)['short'])->toBe('Anna')
        ->and($this->rooms->join($user, 'entry', $this->c->entry->id, 1)['name'])->toBe('Anna Keller');
});

it('marks the top of the owner chain, as the write lock reads it', function () {
    $c = $this->c;
    Multiplayer::cache()->flush();
    $active = app(ActiveRooms::class);

    // A nested entry (a card) has an edit page and a room of its own: the join marks its owner, and
    // the card with a nested mark (NestedRoomsTest).
    $card = $c->cardIds[0];
    expect($this->rooms->join($c->admin, 'entry', $card, 1))->toBeArray()
        ->and($active->has($c->entry->id))->toBeTrue()
        ->and($active->has($card))->toBeFalse()
        ->and($active->hasNested($card))->toBeTrue()
        ->and(ActiveRooms::rootOf($card))->toBe($c->entry->id)
        // The card of the shared draft: up through the draft to its entry.
        ->and(ActiveRooms::rootOf($c->draftCardId))->toBe($c->entry->id);

    // Each other room marks the root of its element.
    foreach ([['entry', $c->entry->id, $c->entry->id], ['draft', $c->draft->draftId, $c->entry->id], ['asset', $c->asset->id, $c->asset->id], ['user', $c->editor->id, $c->editor->id]] as [$kind, $id, $root]) {
        Multiplayer::cache()->flush();
        expect($this->rooms->join($c->admin, $kind, $id, 1))->toBeArray()
            ->and($active->has($root))->toBeTrue();
    }
});

it('lets an editor join when a user condition hides a native field from them, also in a Matrix entry type', function () {
    $c = $this->c;
    $title = $c->entry->getFieldLayout()->getElementsByType(TitleField::class)[0];
    $title->setUserCondition(ADMINS_ONLY);

    expect($this->rooms->join($c->editor, 'entry', $c->entry->id, 1)['protected'] ?? null)->toBe(['title' => 'hidden'])
        ->and($this->rooms->join($c->admin, 'entry', $c->entry->id, 1)['protected'] ?? null)->toBe([]);

    $title->setUserCondition(null);
    $nested = null;
    foreach ($c->entry->getFieldLayout()->getCustomFields() as $field) {
        if ($field instanceof Matrix) {
            foreach ($field->getFieldLayoutProviders() as $provider) {
                $nested ??= $provider->getFieldLayout()?->getElementsByType(TitleField::class)[0] ?? null;
            }
        }
    }
    expect($nested)->not->toBeNull();

    // The cards field is in cards view: its entries open in a slideout.
    $nested->setUserCondition(ADMINS_ONLY);
    expect($this->rooms->join($c->editor, 'entry', $c->entry->id, 1)['protected'] ?? null)->toBe(['element:*|title' => 'hidden']);
});
