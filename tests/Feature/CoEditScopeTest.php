<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Multiplayer;
use Anvildev\Multiplayer\Rooms\Rooms;
use Anvildev\Multiplayer\Rooms\CoEditScope;
use Anvildev\Multiplayer\Settings;
use Anvildev\Multiplayer\Tests\Content;
use CraftCms\Cms\Element\Events\ElementEditorPayloadResolving;
use CraftCms\Cms\Plugin\Plugins;
use CraftCms\Cms\Plugin\PluginSettingsUi;
use CraftCms\Cms\ProjectConfig\ProjectConfig;
use CraftCms\Cms\Support\Facades\EntryTypes;
use CraftCms\Cms\Support\Facades\Sections;
use CraftCms\Cms\Support\Facades\Sites;
use Illuminate\Support\Facades\Config;

// The scope of co-editing: the sections, entry types and sites where users co-edit entries.

beforeEach(function () {
    $this->c = Content::make();
    $this->rooms = new Rooms;
    $this->settings = Multiplayer::settings();
    $this->article = EntryTypes::getEntryTypeByHandle('article')->uid;
    $this->site = Sites::getSiteById(1)->uid;
});

/** Tells if the admin may join the live entry, the shared draft and the room of the first card. */
function joins(object $test): array
{
    $c = $test->c;

    return [
        'entry' => $test->rooms->join($c->admin, Rooms::ENTRY, $c->entry->id, 1) !== false,
        'draft' => $test->rooms->join($c->admin, Rooms::DRAFT, $c->draft->draftId, 1) !== false,
        'card' => $test->rooms->join($c->admin, Rooms::ENTRY, $c->cardIds[0], 1) !== false,
    ];
}

it('co-edits every section, entry type and site by default', function () {
    expect($this->settings->sections)->toBe('*')
        ->and($this->settings->entryTypes)->toBe('*')
        ->and($this->settings->sites)->toBe('*')
        ->and($this->settings->newSections)->toBeFalse()
        ->and(joins($this))->toBe(['entry' => true, 'draft' => true, 'card' => true]);
});

it('scopes by section, also for a nested entry on its own edit page', function () {
    $this->settings->sections = ['some-other-section'];
    expect(joins($this))->toBe(['entry' => false, 'draft' => false, 'card' => false]);

    $this->settings->sections = [$this->c->section->uid];
    expect(joins($this))->toBe(['entry' => true, 'draft' => true, 'card' => true]);
});

it('scopes by entry type', function () {
    $this->settings->entryTypes = [$this->article];

    // The card's own entry type (Text block) is not selected.
    expect(joins($this))->toBe(['entry' => true, 'draft' => true, 'card' => false]);

    $this->settings->entryTypes = [];
    expect(joins($this))->toBe(['entry' => false, 'draft' => false, 'card' => false]);
});

it('scopes by site', function () {
    $this->settings->sites = ['some-other-site'];
    expect(joins($this)['entry'])->toBeFalse();

    $this->settings->sites = [$this->site];
    expect(joins($this)['entry'])->toBeTrue();
});

it('does not scope assets and user accounts', function () {
    $this->settings->sections = [];
    $this->settings->entryTypes = [];
    $this->settings->sites = [];

    expect($this->rooms->join($this->c->admin, Rooms::ASSET, $this->c->asset->id, 1))->toBeArray()
        ->and($this->rooms->join($this->c->admin, Rooms::USER, $this->c->admin->id, 1))->toBeArray();
});

it('leaves a new section out of a list, unless new sections co-edit', function () {
    // The list was saved when News did not exist: News is new, so it is not excluded.
    $this->settings->sections = ['old-section'];
    $this->settings->excludedSections = ['older-section'];
    expect(joins($this)['entry'])->toBeFalse();

    $this->settings->newSections = true;
    expect(joins($this)['entry'])->toBeTrue();

    // A section that the admin saw and did not select stays out.
    $this->settings->excludedSections = ['older-section', $this->c->section->uid];
    expect(joins($this)['entry'])->toBeFalse();
});

it('shows a new section selected on the settings page, and a save keeps it in the scope', function () {
    $this->settings->sections = ['old-section'];
    $this->settings->excludedSections = ['older-section'];
    $this->settings->newSections = true;

    expect($this->settings->validationData()['sections'])->toContain($this->c->section->uid)
        ->not->toContain('older-section');

    // A save excludes the sections and entry types that exist now and are not selected.
    $this->settings->sections = $this->settings->validationData()['sections'];
    $this->settings->entryTypes = [];
    Multiplayer::getInstance()->beforeSaveSettings();
    expect($this->settings->excludedSections)->not->toContain($this->c->section->uid)
        ->and($this->settings->excludedEntryTypes)->toContain($this->article);
    expect(joins($this)['entry'])->toBeFalse();
});

it('reads the "All" checkbox and an empty selection', function () {
    expect(Settings::scopeList('*'))->toBe('*')
        ->and(Settings::scopeList(['*', 'a']))->toBe('*')
        ->and(Settings::scopeList(''))->toBe([])
        ->and(Settings::scopeList(['a', 'b']))->toBe(['a', 'b']);
});

it('puts a scope value that is not valid back to all', function () {
    $this->settings->sections = 'news';
    $this->settings->sites = [5];
    $this->settings->sanitize();

    expect($this->settings->sections)->toBe('*')
        ->and($this->settings->sites)->toBe('*');
});

it('tells the edit page if its entry is in the scope', function () {
    $event = new ElementEditorPayloadResolving($this->c->entry, ['elementId' => $this->c->entry->id], 'main-form');
    CoEditScope::payload($event);
    expect($event->data['multiplayer'])->toBe(['inScope' => true]);

    $this->settings->sections = [];
    $event = new ElementEditorPayloadResolving($this->c->entry, [], 'main-form');
    CoEditScope::payload($event);
    expect($event->data['multiplayer'])->toBe(['inScope' => false]);

    $event = new ElementEditorPayloadResolving($this->c->asset, [], 'main-form');
    CoEditScope::payload($event);
    expect($event->data)->toBe([]);
});

it('shows the scope on the settings page and stores it with the excluded sections', function () {
    $payload = app(PluginSettingsUi::class)->render(Multiplayer::getInstance());
    expect(json_encode($payload))->toContain('All sections')->toContain('News')->toContain('newSections');

    expect(app(Plugins::class)->savePluginSettings(Multiplayer::getInstance(), ['sections' => [$this->c->section->uid], 'sites' => '*']))->toBeTrue();

    $stored = app(ProjectConfig::class)->get(ProjectConfig::PATH_PLUGINS.'.multiplayer.settings');
    expect($stored['sections'])->toBe([$this->c->section->uid])
        // "All" is stored as a list, which the checkboxes of the settings page read.
        ->and($stored['sites'])->toBe(['*'])
        ->and(Settings::scopeList(Multiplayer::getInstance()->getSettings()->sites))->toBe('*')
        ->and(Multiplayer::getInstance()->getSettings()->validationData()['sites'])->toBe(['*'])
        ->and($stored['excludedSections'] ?? [])->not->toContain($this->c->section->uid);
});

it('keeps an empty selection after a save, so that nothing co-edits', function () {
    expect(app(Plugins::class)->savePluginSettings(Multiplayer::getInstance(), ['sites' => '']))->toBeTrue();

    $stored = app(ProjectConfig::class)->get(ProjectConfig::PATH_PLUGINS.'.multiplayer.settings');
    expect($stored['sites'])->toBe('')
        ->and(Settings::scopeList($stored['sites']))->toBe([]);
});

it('reads no sections when it checks the settings at boot', function () {
    $this->settings->sections = ['old-section'];
    $this->settings->newSections = true;

    // The settings page shows the new sections selected; the check at boot does not read them.
    expect($this->settings->validationData()['sections'])->toContain($this->c->section->uid);

    Sections::partialMock()->shouldNotReceive('getAllSections');
    EntryTypes::partialMock()->shouldNotReceive('getAllEntryTypes');
    expect($this->settings->sanitize())->toBe([]);
});

it('does not change a scope that config/craft/multiplayer.php sets when the settings page saves', function () {
    Config::set('craft.multiplayer', ['sections' => ['a'], 'newSections' => true]);
    $this->settings->sections = ['a'];
    $this->settings->newSections = true;

    Multiplayer::getInstance()->beforeSaveSettings();
    expect($this->settings->excludedSections)->toBe([]);
});
