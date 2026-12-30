<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer;

use Anvildev\Multiplayer\Comments\CommentAnchors;
use Anvildev\Multiplayer\Console\CheckCommand;
use Anvildev\Multiplayer\Http\Middleware\EntryWriteLock;
use Anvildev\Multiplayer\Relay\CacheGarbage;
use Anvildev\Multiplayer\Relay\Relay;
use Anvildev\Multiplayer\Rooms\AccessWatcher;
use Anvildev\Multiplayer\Rooms\ActiveRooms;
use Anvildev\Multiplayer\Rooms\DraftCards;
use Anvildev\Multiplayer\Rooms\MemberPolicies;
use Anvildev\Multiplayer\Rooms\Memberships;
use Anvildev\Multiplayer\Rooms\RecentJoins;
use Anvildev\Multiplayer\Rooms\RevokedUsers;
use Anvildev\Multiplayer\Rooms\RoomRegistry;
use Anvildev\Multiplayer\Rooms\Rooms;
use Anvildev\Multiplayer\Rooms\RichTextEntries;
use Anvildev\Multiplayer\Rooms\SaveListener;
use Anvildev\Multiplayer\Rooms\CoEditScope;
use Anvildev\Multiplayer\Utilities\LiveSessions;
use CraftCms\Cms\Activity\Models\ActivityEvent;
use CraftCms\Cms\Element\Events\DraftApplied;
use CraftCms\Cms\Element\Events\DraftApplying;
use CraftCms\Cms\Element\Events\ElementDeleted;
use CraftCms\Cms\Element\Events\ElementDeleting;
use CraftCms\Cms\Element\Events\ElementEditorPayloadResolving;
use CraftCms\Cms\Element\Events\ElementSaved;
use CraftCms\Cms\Element\Events\ElementSaving;
use CraftCms\Cms\Entry\Events\EntryMovedToSection;
use CraftCms\Cms\Plugin\Events\PluginSettingsSaved;
use CraftCms\Cms\Element\Events\NestedElementsDuplicated;
use CraftCms\Cms\Cms;
use CraftCms\Cms\GarbageCollection\Events\RunningGarbageCollection;
use CraftCms\Cms\Plugin\Plugin;
use CraftCms\Cms\Plugin\PluginSettings;
use CraftCms\Cms\ProjectConfig\ProjectConfig;
use CraftCms\Cms\ProjectConfig\ProjectConfigHelper;
use CraftCms\Cms\Entry\Data\EntryType;
use CraftCms\Cms\Section\Data\Section;
use CraftCms\Cms\Site\Data\Site;
use CraftCms\Cms\Support\Facades\EntryTypes;
use CraftCms\Cms\Support\Facades\Sections;
use CraftCms\Cms\Support\Facades\Sites;
use CraftCms\Cms\Ui\Controls\BooleanMenu;
use CraftCms\Cms\Ui\Controls\Choice;
use CraftCms\Cms\Ui\Controls\Lightswitch;
use CraftCms\Cms\Ui\Controls\Number;
use CraftCms\Cms\Ui\Enums\ChoicePresentation;
use CraftCms\Cms\Ui\Nodes\Field as UiField;
use CraftCms\Cms\Ui\Nodes\TemplateContent;
use CraftCms\Cms\Ui\Ui;
use CraftCms\Cms\Ui\UiContext;
use CraftCms\Cms\User\Contracts\CraftUser;
use CraftCms\Cms\User\Data\Permission;
use CraftCms\Cms\User\Events\UserAssignedToGroups;
use CraftCms\Cms\User\Events\UserDeactivated;
use CraftCms\Cms\User\Events\UserGroupDeletionApplying;
use CraftCms\Cms\User\Events\UserGroupPermissionsSaved;
use CraftCms\Cms\User\Events\UserPermissionsSaved;
use CraftCms\Cms\User\Events\UserSuspended;
use Illuminate\Cache\RateLimiting\Limit;
use Illuminate\Contracts\Cache\Repository;
use Illuminate\Http\Request;
use Illuminate\Routing\Router;
use Illuminate\Support\Collection;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\Config;
use Illuminate\Support\Facades\Event;
use Illuminate\Support\Facades\Gate;
use Illuminate\Support\Facades\RateLimiter;
use Override;

use function CraftCms\Cms\t;

/**
 * Multiplayer: real-time co-editing of entries, shared drafts, assets and user accounts in the Craft 6
 * control panel.
 *
 * The control panel script binds the fields of the edit page to a Yjs document that all members of
 * the room share. Craft's own autosave stores the merged content.
 */
class Multiplayer extends Plugin
{
    /** Lets a user who is not an admin join co-editing rooms (with the entry's own save rights). */
    public const string PERMISSION = 'multiplayer-coEdit';

    /** "Watch live sessions": join a room as a watcher, with the `watchRole` setting on. */
    public const string WATCH_PERMISSION = 'multiplayer-watch';

    /** "Moderate live sessions": end a session for everyone, remove a member, end a member's claim (see Moderation). */
    public const string MODERATE_PERMISSION = 'multiplayer-moderate';

    /** The prefix of the co-edit permission of a section, nested in PERMISSION (see sectionPermission()). */
    public const string SECTION_PERMISSION = 'multiplayer-coEditSection';

    /** Raise it with each new migration: see CONTRIBUTING.md, "Changes", and MigrationsTest. */
    public string $schemaVersion = '1.0.0';

    public bool $hasCpSettings = true;

    /**
     * Craft prints these scripts on every control panel page. cp.js is a small loader: it loads the main
     * script only on element edit pages. The main script then checks if the page has a room: a shared
     * draft, a live entry, an asset or a user account.
     *
     * @var array<string, string>
     */
    protected array $scripts = [
        __DIR__.'/../resources/dist/cp.js' => 'cp.js',
    ];

    /**
     * Published next to the loader, and not printed: the loader loads the main script, and the main script
     * loads the WebSocket client (laravel-echo, pusher-js) only for the `echo` and `auto` transports.
     *
     * @var array<string, string>
     */
    protected array $publishables = [
        __DIR__.'/../resources/dist/cp-main.js' => 'cp-main.js',
        __DIR__.'/../resources/dist/cp-echo.js' => 'cp-echo.js',
        // The "Test connection" button of the plugin settings (see diagnosticsButton()).
        __DIR__.'/../resources/dist/cp-diagnostics.js' => 'cp-diagnostics.js',
        // The avatars on the entry index: the loader loads it on entry index pages.
        __DIR__.'/../resources/dist/cp-index.js' => 'cp-index.js',
    ];

    /** @var list<class-string> */
    protected array $utilities = [LiveSessions::class];

    /** `multiplayer:check`: the server checks of the setup (see Diagnostics). */
    protected array $commands = [CheckCommand::class];

    /** Set when Octane starts a new request: the settings are read again before their next use. */
    private bool $settingsStale = false;

    /**
     * Registers the plugin's bindings, event listeners, the entry write lock (EntryWriteLock) and the
     * rate limits of its actions.
     */
    public function boot(Router $router): void
    {
        // Craft has set the settings from the project config and from config/craft/multiplayer.php.
        // That file's values come in without a check.
        $settings = $this->getSettings();
        if ($settings instanceof Settings) {
            $settings->sanitize();
        }

        // Octane: a worker keeps this plugin instance and its settings between requests, but Craft
        // reads the project config again before each one. So a settings change (on any worker or
        // server) applies at once, as on PHP-FPM. Craft's own listener resets the project config
        // after this one runs, so mark the settings and read them on their next use.
        Event::listen(['Laravel\\Octane\\Events\\RequestReceived', 'Laravel\\Octane\\Events\\TaskReceived', 'Laravel\\Octane\\Events\\TickReceived'], function (): void {
            $this->settingsStale = true;
        });

        $router->pushMiddlewareToGroup('craft.cp', EntryWriteLock::class);

        // One instance: it remembers which broadcasters have the room channels.
        $this->app->singleton(Rooms::class);

        // The room caches use the plugin's cache store. Without these bindings, the container
        // fills their cache parameter with the app's default store. Not singletons: under
        // Octane the setting `cacheStore` can change between requests.
        $this->app->bind(ActiveRooms::class, fn () => new ActiveRooms(self::cache()));
        $this->app->bind(RevokedUsers::class, fn () => new RevokedUsers(self::cache()));
        $this->app->bind(Memberships::class, fn () => new Memberships(self::cache()));
        $this->app->bind(MemberPolicies::class, fn () => new MemberPolicies(self::cache()));
        $this->app->bind(RecentJoins::class, fn () => new RecentJoins(self::cache()));
        $this->app->bind(RoomRegistry::class, fn ($app) => new RoomRegistry(self::cache(), $app->make(Relay::class), $app->make(RecentJoins::class), $app->make(RevokedUsers::class)));
        // The relay on the same store, with the member TTL of the settings (Relay::memberTtl()).
        $this->app->bind(Relay::class, fn ($app) => new Relay(self::cache(), Relay::memberTtl(self::settings()), $app->make(RevokedUsers::class)));

        // The Live sessions utility follows the plugin's rule, not Craft's utility permission: an ability
        // with its own callback wins over Craft's permission check (AuthServiceProvider).
        Gate::define('utility:'.LiveSessions::id(), fn (CraftUser $user) => LiveSessions::canView($user));

        // The edit page of an entry learns if the entry is in the scope of co-editing.
        Event::listen(ElementEditorPayloadResolving::class, [CoEditScope::class, 'payload']);

        // Tell a room when its entry is saved or its shared draft is applied.
        $this->app->scoped(SaveListener::class);
        Event::listen(ElementSaving::class, [SaveListener::class, 'saving']);
        Event::listen(ElementSaved::class, [SaveListener::class, 'saved']);
        Event::listen(ElementSaved::class, [SaveListener::class, 'changedOutside']);
        // Nested entries inside CKEditor in a live entry: no copy for each member's draft.
        Event::listen(ElementSaving::class, [RichTextEntries::class, 'saving']);
        Event::listen(ElementDeleted::class, [SaveListener::class, 'deleted']);
        Event::listen(DraftApplying::class, [SaveListener::class, 'applying']);
        Event::listen(DraftApplied::class, [SaveListener::class, 'applied']);
        Event::listen(NestedElementsDuplicated::class, [SaveListener::class, 'nestedDuplicated']);

        // Tell the rooms when a member's access changes (see AccessWatcher).
        Event::listen([UserPermissionsSaved::class, UserAssignedToGroups::class], [AccessWatcher::class, 'userChanged']);
        Event::listen(UserGroupPermissionsSaved::class, [AccessWatcher::class, 'groupPermissionsSaved']);
        // Not UserLocked: Craft keeps locked users signed in, and so the rooms keep them too.
        Event::listen([UserSuspended::class, UserDeactivated::class], [AccessWatcher::class, 'blocked']);
        Event::listen(UserGroupDeletionApplying::class, [AccessWatcher::class, 'groupDeleting']);
        Event::listen(ElementDeleted::class, [AccessWatcher::class, 'deleted']);
        Event::listen(PluginSettingsSaved::class, [AccessWatcher::class, 'settingsSaved']);
        Event::listen([ElementSaved::class, EntryMovedToSection::class], [AccessWatcher::class, 'entryMoved']);

        // Keep the cards that other members use when a member discards their draft.
        $this->app->scoped(DraftCards::class);
        Event::listen(DraftApplying::class, [DraftCards::class, 'applying']);
        Event::listen(ElementDeleting::class, [DraftCards::class, 'deleting']);

        // A comment that Craft deletes loses its anchor. Craft records the deletion as a new
        // activity event (CommentDeleted, rootEventId: the comment); it has no event class of its own.
        Event::listen('eloquent.created: '.ActivityEvent::class, [CommentAnchors::class, 'onActivityEvent']);

        // Delete the relay's expired items from a database cache store (see CacheGarbage).
        Event::listen(RunningGarbageCollection::class, [CacheGarbage::class, 'collect']);

        // Limits for each user, a minute. A relay member polls up to about 3 times a second in each tab. A
        // page sends the join checks (auth, rooms/keep) a few times when it opens and then every 30 minutes.
        $perUser = fn (string $name, int $perMinute) => fn (Request $request) => Limit::perMinute($perMinute)
            ->by("multiplayer-$name:".(auth(Cms::config()->security->getAuthGuard())->id() ?? $request->ip()));
        RateLimiter::for('multiplayer-relay', $perUser('relay', 1200));
        RateLimiter::for('multiplayer-cards', $perUser('cards', 120));
        RateLimiter::for('multiplayer-join', $perUser('join', 60));
        RateLimiter::for('multiplayer-moderate', $perUser('moderate', 60));
        // An entry index page asks once when it opens, when its rows change, and every 30 s.
        RateLimiter::for('multiplayer-index', $perUser('index', 60));
        // As Craft's own comment routes (throttle:60,1).
        RateLimiter::for('multiplayer-comments', $perUser('comments', 60));
        // A page loads the anchors when it opens, for each slideout, and after each changed comment.
        RateLimiter::for('multiplayer-anchors', $perUser('anchors', 240));
    }

    /**
     * Craft builds plugin settings once, in `Plugins::createPlugin()`, from the project config that
     * `Plugins::getPluginConfigData()` reads and from `config/craft/multiplayer.php`. Under Octane,
     * `PrepareCraftForNextOperation::prepare()` does not refresh them. So this method copies that merge after
     * each operation starts (see `$settingsStale`). It leaves out `Plugins::$pluginConfigs` (a plugin's
     * entry in the app config), which this plugin does not use. `CompatTest` compares the copy with Craft's
     * merge.
     */
    #[Override]
    public function getSettings(): ?PluginSettings
    {
        if ($this->settingsStale) {
            $this->settingsStale = false;
            $stored = app(ProjectConfig::class)->get(ProjectConfig::PATH_PLUGINS.".$this->handle.settings") ?? [];
            // From the defaults, so that a setting removed from the project config does not keep its old value.
            $this->setSettings(array_merge(
                (new Settings)->validationData(),
                ProjectConfigHelper::unpackAssociativeArrays((array) $stored),
                (array) Config::get("craft.$this->handle", []),
            ));
            $settings = parent::getSettings();
            if ($settings instanceof Settings) {
                $settings->sanitize();
            }
        }

        return parent::getSettings();
    }

    /** The plugin settings, with the overrides from `config/craft/multiplayer.php`. */
    public static function settings(): Settings
    {
        $settings = static::getInstance()->getSettings();

        return $settings instanceof Settings ? $settings : new Settings;
    }

    /** The plugin's cache store (see cacheStoreName()). */
    public static function cache(): Repository
    {
        return Cache::store(self::cacheStoreName());
    }

    /** The name of the plugin's cache store: the setting `cacheStore`, else the app's default store. */
    public static function cacheStoreName(): string
    {
        return self::settings()->cacheStore ?? (string) config('cache.default');
    }

    #[Override]
    protected static function createSettings(): ?PluginSettings
    {
        return new Settings;
    }

    /** The co-edit permission of a section: a user co-edits its entries only with it. */
    public static function sectionPermission(string $sectionUid): string
    {
        return self::SECTION_PERMISSION.':'.$sectionUid;
    }

    #[Override]
    protected function getPermissions(): array
    {
        return [
            new Permission(
                key: self::PERMISSION,
                label: t('Co-edit live with others', category: 'multiplayer'),
                info: t('Users edit together in shared drafts, live entries, assets and user accounts. The user also needs Craft’s own permission to save the entry, draft, asset or user account.', category: 'multiplayer'),
                // As Craft's own section permissions: one for each section, keyed by its UID.
                nested: Sections::getAllSections()->map(fn (Section $section) => new Permission(
                    key: self::sectionPermission((string) $section->uid),
                    label: t('Co-edit entries in “{section}”', category: 'multiplayer', parameters: ['section' => t((string) $section->name, category: 'site')]),
                ))->values(),
            ),
            new Permission(
                key: self::WATCH_PERMISSION,
                label: t('Watch live sessions', category: 'multiplayer'),
                info: t('Users who may view an entry, a draft or an asset, but not save it, see the live content and the others’ carets. They cannot change anything. The setting “Watch role” must be on.', category: 'multiplayer'),
            ),
            new Permission(
                key: self::MODERATE_PERMISSION,
                label: t('Moderate live sessions', category: 'multiplayer'),
                info: t('Users end a live session for everyone (in the presence bar and in the Live sessions utility), remove a member from a session, and end another member’s claim of a field. The members keep their content.', category: 'multiplayer'),
            ),
        ];
    }

    /** With $newSections, stores the sections and entry types that the admin did not select (see Settings). */
    #[Override]
    public function beforeSaveSettings(): bool
    {
        self::settings()->excludeUnselected((array) Config::get("craft.$this->handle", []));

        return parent::beforeSaveSettings();
    }

    #[Override]
    public function settingsUi(UiContext $context = new UiContext): ?Ui
    {
        $t = fn (string $message) => t($message, category: 'multiplayer');

        return Ui::make([
            self::diagnosticsButton($t),
            UiField::make($t('Transport'), Choice::make('transport')
                ->options([
                    ['label' => $t('Automatic: WebSocket if available, else HTTP'), 'value' => 'auto'],
                    ['label' => $t('WebSocket only (Reverb, Pusher, Soketi or Ably)'), 'value' => 'echo'],
                    ['label' => $t('HTTP relay only (no WebSocket server needed)'), 'value' => 'http'],
                    ['label' => $t('Off: each user edits alone'), 'value' => 'off'],
                ])
                ->presentation(ChoicePresentation::Radios))
                ->instructions($t('How the browsers in a room reach each other. The WebSocket uses the app’s broadcast connection (`BROADCAST_CONNECTION`).')),
            UiField::make($t('Co-edit shared drafts'), Lightswitch::make('drafts'))
                ->instructions($t('Users who open the same shared draft edit it together.')),
            UiField::make($t('Co-edit live entries'), Lightswitch::make('liveEntries'))
                ->instructions($t('Users who open the same entry edit it together. Each user autosaves into their own draft with the merged content, and “Save” stores everyone’s work.')),
            self::scopeField($t('Sections'), 'sections', Sections::getAllSections(), $t('All sections'))
                ->instructions($t('The sections whose entries users co-edit.')),
            self::scopeField($t('Entry types'), 'entryTypes', EntryTypes::getAllEntryTypes(), $t('All entry types'))
                ->instructions($t('The entry types that users co-edit, also in Matrix fields on their own edit page.')),
            self::scopeField($t('Sites'), 'sites', Sites::getAllSites(withDisabled: true), $t('All sites'))
                ->instructions($t('The sites in which users co-edit entries.')),
            UiField::make($t('Co-edit in new sections'), Lightswitch::make('newSections'))
                ->instructions($t('With selected sections or entry types: a section or entry type that is made later co-edits too. Off: it does not co-edit until you select it.')),
            UiField::make($t('Co-edit assets'), Lightswitch::make('assets'))
                ->instructions($t('Users who open the same asset edit it together. Assets have no drafts: “Save” stores everyone’s changes.')),
            UiField::make($t('Co-edit user accounts'), Lightswitch::make('users'))
                ->instructions($t('Users who open the same user account edit its profile together, as with assets.')),
            UiField::make($t('Show other people’s carets'), Lightswitch::make('showCarets'))
                ->instructions($t('The default for each user. Each user can change it in the menu of the presence bar. The presence bar and the field rings always show.')),
            UiField::make($t('Author colors'), Lightswitch::make('authorColors'))
                ->instructions($t('Users can show who wrote which text in a text field or a CKEditor field in this session, in the color of each author. Each user turns the colors on in the menu of the presence bar; they are off by default.')),
            UiField::make($t('Soft locks on value fields'), Lightswitch::make('softLocks'))
                ->instructions($t('A dropdown, date, picker or other value field that a user focuses is read-only for the other users until the user leaves it. Text fields never lock. Off: the last change wins.')),
            UiField::make($t('Soft lock idle time'), Number::make('softLockIdle')->min(0)->max(Settings::SOFT_LOCK_IDLE_MAX)->size(4)->suffix($t('seconds')))
                ->instructions($t('A soft lock ends after this time without input in the field. 0: it ends only when the user leaves the field or the room.')),
            UiField::make($t('Claims of value fields'), Lightswitch::make('claims'))
                ->instructions($t('A user can keep a dropdown, date, picker or other value field (“Keep for me”). The field is read-only for the other users until the user releases it, leaves the room, or the maximum time ends.')),
            UiField::make($t('Maximum time of a claim'), Number::make('claimMaxTime')->min(60)->max(Settings::CLAIM_MAX_TIME_MAX)->size(5)->suffix($t('seconds')))
                ->instructions($t('A claim ends after this time.')),
            UiField::make($t('Watch role'), Lightswitch::make('watchRole'))
                ->instructions($t('Users with the permission “Watch live sessions” who may view an entry, a draft or an asset, but not save it, join its live session as watchers. They see the live content and cannot change anything.')),
            UiField::make($t('Maximum editors in a room'), Number::make('maxEditors')->min(1)->max(Settings::MAX_EDITORS_MAX)->size(4))
                ->instructions($t('The most users who edit in one live session at the same time. A user with two tabs counts once, and watchers do not count. Another user who opens the page then edits alone. Empty: no limit.')),
            UiField::make($t('Anchored comments'), Lightswitch::make('anchoredComments'))
                ->instructions($t('Users can select text in a CKEditor field and add a comment on it. The comment is a normal Craft comment of the element, with a link to the text. Off: only Craft’s own comments.')),
            UiField::make($t('Idle timeout'), Number::make('idleTimeout')->min(0)->max(Settings::IDLE_TIMEOUT_MAX)->size(4)->suffix($t('minutes')))
                ->instructions($t('A browser tab that is hidden for this time leaves the room. It joins again with the newest content when the user comes back to it. 0 turns the timeout off.')),
            UiField::make($t('Removal time'), Number::make('removalTime')->min(1)->max(Settings::REMOVAL_TIME_MAX)->size(4)->suffix($t('minutes')))
                ->instructions($t('A user whom a moderator removes from a live session cannot join that room again for this time.')),
            UiField::make($t('Entry write lock'), BooleanMenu::make('writeLock')
                ->yesLabel($t('On'))
                ->noLabel($t('Off'))
                ->includeEnvVars())
                ->instructions($t('Runs the saves of one entry one after the other, so that two users’ autosaves do not end in a database deadlock. Keep it on unless your cache store is not shared by all servers.')),
        ]);
    }

    /**
     * The "Test connection" button: the loader (resources/js/loader.js) runs the checks of the saved
     * settings on a click and shows the results below it (see DiagnosticsController). The results box is
     * a live region that is in the page from the start, so a screen reader reads the results when they come.
     *
     * @param  callable(string): string  $t
     */
    private static function diagnosticsButton(callable $t): TemplateContent
    {
        $e = fn (string $text) => htmlspecialchars($text, ENT_QUOTES);

        return TemplateContent::make('multiplayer-diagnostics', '<div data-multiplayer-diagnostics>'
            .'<craft-button type="button">'.$e($t('Test connection')).'</craft-button>'
            .'<p class="light">'.$e($t('Checks the saved settings: the transport, the broadcaster, the cache store, the relay and the versions. Then this browser connects to a test room and sends a message from one connection to another. Save your changes first.')).'</p>'
            .'<div data-multiplayer-results role="status" data-load-error="'.$e($t('The script of the checks did not load. Reload the page, and check that the plugin files are published.')).'"></div></div>')->trusted();
    }

    /**
     * A scope setting with a checkbox for each section, entry type or site, and "All".
     *
     * @param  Collection<int, Section|EntryType|Site>  $items
     */
    private static function scopeField(string $label, string $setting, Collection $items, string $allLabel): UiField
    {
        return UiField::make($label, Choice::make($setting)->multiple()
            ->options($items->map(fn (Section|EntryType|Site $item) => ['label' => $item->name, 'value' => $item->uid])->values()->all())
            ->allOption($allLabel));
    }
}
