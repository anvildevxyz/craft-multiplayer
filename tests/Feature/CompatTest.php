<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Http\Middleware\EntryWriteLock;
use Anvildev\Multiplayer\Multiplayer;
use CraftCms\Cms\Database\Table;
use CraftCms\Cms\Plugin\Plugins;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Event;
use Illuminate\Support\Facades\Route;
use Illuminate\Support\Facades\Schema;

// Every Craft internal the plugin depends on still exists. Run it after each Craft update: a failure names
// what changed, and the section "Craft internals" in docs/architecture.md says where the plugin uses it.

it('has the method', function (string $class, string $name) {
    expect((class_exists($class) || interface_exists($class)) && method_exists($class, $name))->toBeTrue();
})->with([
    [CraftCms\Cms\Element\Drafts::class, 'createDraft'],
    [CraftCms\Cms\Element\Drafts::class, 'getDraftIdsForElement'],
    [CraftCms\Cms\Workflow\Workflows::class, 'withContentChangeLock'],
    [CraftCms\Cms\Release\Releases::class, 'lockElements'],
    [CraftCms\Cms\Element\Elements::class, 'getElementById'],
    [CraftCms\Cms\Element\Elements::class, 'deleteElement'],
    [CraftCms\Cms\Element\Elements::class, 'touchElementAndOwners'],
    [CraftCms\Cms\Element\Elements::class, 'mergeCanonicalChanges'],
    [CraftCms\Cms\Plugin\PluginSettings::class, 'validationData'],
    [CraftCms\Cms\Ui\Controls\BooleanMenu::class, 'optionValue'],
    [CraftCms\Cms\Support\Env::class, 'parseBoolean'],
    [CraftCms\Cms\FieldLayout\LayoutElements\CustomField::class, 'getEditCondition'],
    [CraftCms\Cms\FieldLayout\FieldLayoutComponent::class, 'getUserCondition'],
    [CraftCms\Cms\FieldLayout\FieldLayout::class, 'getCustomFieldElements'],
    [CraftCms\Cms\FieldLayout\FieldLayout::class, 'getTabs'],
    [CraftCms\Cms\User\Contracts\CraftUser::class, 'getCraftUserId'],
    [CraftCms\Cms\Http\Controllers\Elements\SaveElementController::class, 'store'],
    [CraftCms\Cms\Http\Controllers\Users\SaveUserController::class, '__invoke'],
    [CraftCms\Cms\Http\Controllers\Elements\ElementDraftsController::class, 'destroy'],
    [CraftCms\Cms\User\UserPermissions::class, 'reset'],
    [CraftCms\Cms\FieldLayout\FieldLayoutCompiler::class, 'compile'],
    [CraftCms\Cms\Plugin\Plugin::class, 'beforeSaveSettings'],
    // Anchored comments: Craft's comment service, and its element requests.
    [CraftCms\Cms\Activity\ActivityComments::class, 'create'],
    [CraftCms\Cms\Activity\ActivityComments::class, 'delete'],
    [CraftCms\Cms\Http\Requests\ActivityRequest::class, 'subject'],
    [CraftCms\Cms\Http\Requests\ActivityRequest::class, 'subjectElement'],
]);

/** Eloquent model events that the plugin listens to (not classes): the deletion of an anchored comment. */
$modelEvents = ['eloquent.created: '.CraftCms\Cms\Activity\Models\ActivityEvent::class];

/** The Craft events that Multiplayer::boot() listens to, with the properties that the listeners read. */
$craftEvents = [
    [CraftCms\Cms\Element\Events\ElementSaved::class, ['element', 'isNew']],
    [CraftCms\Cms\Element\Events\ElementSaving::class, ['element', 'isNew']],
    [CraftCms\Cms\Element\Events\ElementDeleted::class, ['element']],
    [CraftCms\Cms\Element\Events\ElementDeleting::class, ['element']],
    [CraftCms\Cms\Element\Events\DraftApplied::class, ['canonical', 'draft', 'provisional']],
    [CraftCms\Cms\Element\Events\DraftApplying::class, ['draft']],
    [CraftCms\Cms\Element\Events\NestedElementsDuplicated::class, ['manager', 'source', 'target', 'newElementIds']],
    [CraftCms\Cms\User\Events\UserPermissionsSaved::class, ['userId']],
    [CraftCms\Cms\User\Events\UserAssignedToGroups::class, ['userId']],
    [CraftCms\Cms\User\Events\UserGroupPermissionsSaved::class, ['userGroupId']],
    [CraftCms\Cms\User\Events\UserSuspended::class, ['user']],
    [CraftCms\Cms\User\Events\UserDeactivated::class, ['user']],
    [CraftCms\Cms\User\Events\UserGroupDeletionApplying::class, ['userGroup']],
    [CraftCms\Cms\Plugin\Events\PluginSettingsSaved::class, ['plugin']],
    [CraftCms\Cms\Entry\Events\EntryMovedToSection::class, ['entry']],
    [CraftCms\Cms\GarbageCollection\Events\RunningGarbageCollection::class, []],
    [CraftCms\Cms\Element\Events\ElementEditorPayloadResolving::class, ['element', 'data']],
];

it('has the event with its properties', function (string $class, array $properties) {
    expect(class_exists($class))->toBeTrue()
        ->and(array_diff($properties, array_keys(get_class_vars($class))))->toBe([]);
})->with($craftEvents);

it('has a row above for each Craft event that the plugin listens to', function () use ($craftEvents, $modelEvents) {
    $listened = [];
    foreach (Event::getRawListeners() as $event => $listeners) {
        foreach ($listeners as $listener) {
            if (is_array($listener) && is_string($listener[0]) && str_starts_with($listener[0], 'Anvildev\\Multiplayer\\')) {
                $listened[] = $event;
            }
        }
    }

    expect(array_values(array_unique($listened)))->toEqualCanonicalizing([...array_column($craftEvents, 0), ...$modelEvents]);
});

// A comment deletion is a new activity event (CommentDeleted) whose rootEventId is the comment
// (CommentAnchors::onActivityEvent()).
it('records a comment deletion as a CommentDeleted event of the comment', function () {
    $c = Anvildev\Multiplayer\Tests\Content::make();
    $comments = app(CraftCms\Cms\Activity\ActivityComments::class);
    $comment = $comments->create($c->entry, $c->admin, null, 'A comment.');

    $deleted = $comments->delete($comment, $c->admin);

    expect($comment->eventType)->toBe(CraftCms\Cms\Activity\EventTypes\CommentCreated::class)
        ->and($deleted->eventType)->toBe(CraftCms\Cms\Activity\EventTypes\CommentDeleted::class)
        ->and($deleted->rootEventId)->toBe($comment->id);
});

it('has the class', function (string $class) {
    expect(class_exists($class) || enum_exists($class))->toBeTrue();
})->with([
    CraftCms\Cms\Http\Middleware\StartSessionWithoutPersistence::class,
    CraftCms\Cms\Http\Middleware\SendBroadcasts::class,
    CraftCms\Cms\User\Data\Permission::class,
    CraftCms\Cms\Ui\Controls\Choice::class,
    CraftCms\Cms\Ui\Controls\Lightswitch::class,
    CraftCms\Cms\Ui\Controls\Number::class,
    CraftCms\Cms\Ui\Enums\ChoicePresentation::class,
    CraftCms\Cms\Field\Matrix::class,
    CraftCms\Cms\Field\Addresses::class,
]);

// Tables and columns that CardLists, DraftCards and EntryWriteLock read or write.
it('has the table with its columns', function (string $table, array $columns) {
    $listing = Schema::getColumnListing(DB::getTablePrefix().$table) ?: Schema::getColumnListing($table);

    expect(array_values(array_diff($columns, $listing)))->toBe([]);
})->with([
    ['elements_owners', ['elementId', 'ownerId', 'sortOrder']],
    ['elements', ['id', 'canonicalId', 'draftId', 'revisionId', 'dateDeleted', 'dateCreated', 'dateUpdated', 'dateLastMerged']],
    ['elements_sites', ['elementId', 'siteId']],
    ['drafts', ['id', 'provisional', 'creatorId']],
    ['entries', ['id', 'primaryOwnerId', 'fieldId']],
    ['addresses', ['id', 'primaryOwnerId', 'fieldId']],
    ['contentblocks', ['id', 'primaryOwnerId']],
    // The migration of the section permissions.
    ['userpermissions', ['id', 'name', 'dateCreated', 'dateUpdated', 'uid']],
    ['userpermissions_users', ['permissionId', 'userId', 'dateCreated', 'dateUpdated', 'uid']],
    // The comments of anchored comments.
    ['activityevents', ['id', 'eventType', 'rootEventId', 'subjectType', 'subjectId', 'siteId']],
]);

// Action routes that the write lock matches, with Craft's URI pattern: all of EntryWriteLock::ACTIONS,
// also the plugin's own card routes (routes/actions.php).
it('has the action route', function (string $action) {
    $uris = collect(Route::getRoutes()->getRoutes())->map(fn ($r) => $r->uri());

    expect($uris->contains(fn ($uri) => str_ends_with($uri, "{actionTrigger}/$action")))->toBeTrue();
})->with(EntryWriteLock::ACTIONS);

// The action names that SaveListener compares with the request's route (isFormSave(), deleted()).
it('routes an action to the controller that SaveListener checks', function (string $action, string $actionName) {
    $route = collect(Route::getRoutes()->getRoutes())->first(fn ($r) => str_ends_with($r->uri(), "{actionTrigger}/$action"));

    expect($route?->getActionName())->toBe($actionName);
})->with([
    ['elements/save', CraftCms\Cms\Http\Controllers\Elements\SaveElementController::class.'@store'],
    ['users/save-user', CraftCms\Cms\Http\Controllers\Users\SaveUserController::class],
    ['elements/delete-draft', CraftCms\Cms\Http\Controllers\Elements\ElementDraftsController::class.'@destroy'],
]);

it("uses Craft's lock key for a provisional draft (CardLists::ensureDraft uses the same key)", function () {
    $source = file_get_contents((new ReflectionClass(CraftCms\Cms\Http\Controllers\Elements\ElementDraftsController::class))->getFileName());

    expect($source)->toContain('"provisional-draft:$element->id:$userId"');
});

it('checks the permission savePeerEntryDrafts in the entry policy', function () {
    expect(file_get_contents((new ReflectionClass(CraftCms\Cms\Entry\Policies\EntryPolicy::class))->getFileName()))->toContain('savePeerEntryDrafts:');
});

// Multiplayer::getSettings() copies Craft's settings merge for Octane. It must give the settings that
// Craft gives when it creates the plugin from the stored info.
it("builds the same settings as Craft's Plugins::createPlugin()", function () {
    $plugins = app(Plugins::class);
    $plugins->savePluginSettings(Multiplayer::getInstance(), ['pollQuiet' => 2500, 'assets' => false]);
    config(['craft.multiplayer' => ['pollActive' => 400, 'users' => false]]);

    $row = DB::table(Table::PLUGINS)->where('handle', 'multiplayer')->first();
    $info = (fn () => $this->storedInfoFromRow($row))->call($plugins);
    // A new plugin instance, as at the start of a PHP-FPM request: Plugin::create() reuses a bound instance.
    $plugin = Multiplayer::getInstance();
    unset(app()[Multiplayer::class]);
    $fresh = $plugins->createPlugin('multiplayer', $info);
    app()->singleton(Multiplayer::class, fn () => $plugin);
    expect($fresh)->not->toBe($plugin);
    $craft = $fresh->getSettings()->validationData();

    (fn () => $this->settingsStale = true)->call(Multiplayer::getInstance());
    $copy = Multiplayer::settings()->validationData();

    expect($craft['pollQuiet'])->toBe(2500)
        ->and($craft['pollActive'])->toBe(400)
        ->and($copy)->toBe($craft);
});
