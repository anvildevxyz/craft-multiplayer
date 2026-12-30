<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer;

use Anvildev\Multiplayer\Rooms\RoomKind;
use Anvildev\Multiplayer\Rooms\Rooms;
use Closure;
use CraftCms\Cms\Plugin\PluginSettings;
use CraftCms\Cms\Support\Facades\EntryTypes;
use CraftCms\Cms\Support\Facades\Sections;
use CraftCms\Cms\Support\Env;
use CraftCms\Cms\Ui\Controls\BooleanMenu;
use CraftCms\Cms\Ui\Controls\Choice;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\Log;
use Illuminate\Validation\Rule;

/**
 * The plugin settings. Settings → Plugins → Multiplayer stores them in the project config.
 *
 * `config/craft/multiplayer.php` overrides any of them, for example per environment:
 *
 *     return array_filter([
 *         'transport' => env('MULTIPLAYER_TRANSPORT'),
 *         'writeLock' => env('MULTIPLAYER_WRITE_LOCK'),
 *     ], fn ($value) => $value !== null);
 *
 * Only that file can set the advanced values (poll intervals, client event rate, cache store, and the
 * browser's WebSocket address).
 */
class Settings extends PluginSettings
{
    public const array TRANSPORTS = ['auto', 'echo', 'http', 'off'];

    /** The longest idle time in minutes: one day. */
    public const int IDLE_TIMEOUT_MAX = 1440;

    public const int MAX_EDITORS_MAX = 1000;

    /** The longest removal time (minutes): one day. */
    public const int REMOVAL_TIME_MAX = 1440;

    /** The longest idle time of a soft lock in seconds: one hour. */
    public const int SOFT_LOCK_IDLE_MAX = 3600;

    /** The longest maximum time of a claim in seconds: one day. */
    public const int CLAIM_MAX_TIME_MAX = 86400;

    /**
     * How browsers in a room reach each other:
     *   auto  WebSocket when the broadcaster speaks the Pusher protocol (Reverb, Pusher, Soketi, Ably), else
     *         the HTTP relay; a page whose WebSocket does not connect falls back to the relay
     *   echo  WebSocket only
     *   http  the HTTP relay only: it needs nothing but the PHP host
     *   off   no sync: each user edits alone
     */
    public string $transport = 'auto';

    /** Co-edit shared drafts. */
    public bool $drafts = true;

    /** Co-edit live entries: each member autosaves into a provisional draft with the merged content. */
    public bool $liveEntries = true;

    /** Co-edit assets: the members edit the same form, and "Save" stores everyone's changes. */
    public bool $assets = true;

    /** Co-edit user accounts (the profile screen), as assets. */
    public bool $users = true;

    /**
     * The scope of co-editing for entries (shared drafts and live entries): `'*'` (all) or a list of UIDs.
     * Assets and user accounts have no scope. See inScope().
     *
     * @var '*'|list<string>
     */
    public string|array $sections = '*';

    /** @var '*'|list<string> */
    public string|array $entryTypes = '*';

    /** @var '*'|list<string> */
    public string|array $sites = '*';

    /**
     * With a list of sections or entry types: true lets a section or entry type that is made later
     * co-edit too. Then the excluded lists below decide, not the selected list.
     */
    public bool $newSections = false;

    /**
     * The sections and entry types that do not co-edit when $newSections is on. Each save of the settings
     * page sets them to the ones that the admin did not select (Multiplayer::beforeSaveSettings()).
     *
     * @var list<string>
     */
    public array $excludedSections = [];

    /** @var list<string> */
    public array $excludedEntryTypes = [];

    /**
     * Run the element write actions of one entry one after the other (see EntryWriteLock).
     * A boolean, or an environment variable reference such as `$MULTIPLAYER_WRITE_LOCK`.
     */
    public bool|string $writeLock = true;

    /**
     * Minutes after which a hidden tab leaves the room; 0: never. The tab joins again when it shows.
     */
    public int $idleTimeout = 30;

    /** Minutes in which the join rule refuses a user whom a moderator removed from a room. */
    public int $removalTime = 15;

    /** Show other people's carets, name tags and selections: the default for each user. */
    public bool $showCarets = true;

    /**
     * Let users turn on author colors in text fields and CKEditor fields. Each user turns
     * them on in the menu of the presence bar; they are off by default.
     */
    public bool $authorColors = true;

    /**
     * Soft locks on value fields: a value field (a dropdown, a date, a picker) that a member
     * focuses is read-only for the other members. Off: the last change wins.
     */
    public bool $softLocks = false;

    /** Seconds without input after which a soft lock ends; 0: only when the member leaves the field. */
    public int $softLockIdle = 60;

    /**
     * Claims of value fields: a member can keep a value field ("Keep for me"). It is read-only for
     * the other members until the member releases it, leaves the room, or the maximum time ends.
     */
    public bool $claims = false;

    /** The maximum time of a claim in seconds. */
    public int $claimMaxTime = 1800;

    /**
     * The watch role: a user with the "Watch live sessions" permission who may view an element,
     * but not save it, joins its room as a watcher. Off: such a user gets no room.
     */
    public bool $watchRole = false;

    /**
     * The most users who edit in one room at the same time; null: no limit. A user counts once,
     * with all their tabs. Watchers do not count. An editor who finds the room full edits alone.
     */
    public ?int $maxEditors = null;

    /**
     * Anchored comments: a member selects text in a CKEditor field and adds a Craft comment that
     * points to the text. Off: only Craft's own element comments.
     */
    public bool $anchoredComments = false;

    /** HTTP relay: milliseconds between polls while the room is active. */
    public int $pollActive = 300;

    /** HTTP relay: milliseconds between polls while the room is quiet. */
    public int $pollQuiet = 1500;

    /** The most client events a browser may send in one second; null: from the broadcaster. */
    public ?int $clientEventRate = null;

    /**
     * The plugin's cache store: the HTTP relay, the write lock and the room caches (active rooms, revoked
     * users, recent joins ...); null: the app's default store. All PHP workers and servers must share it:
     * on more than one server, use Redis, Memcached or the database, not `file` or `array`.
     */
    public ?string $cacheStore = null;

    /**
     * The WebSocket address for the browser, when it differs from the address that PHP uses: for
     * example Soketi in Docker (PHP: `soketi:6001`, browser: `wss://example.test:6001`). Null: from the
     * broadcast connection's `host`, `port` and `scheme`.
     */
    public ?string $clientHost = null;

    public ?int $clientPort = null;

    public ?string $clientScheme = null;

    /** True while sanitize() checks the values. */
    private bool $checking = false;

    /** @var array<string, string> the settings that the last sanitize() put back, with the rule's message */
    private array $reset = [];

    /** The seconds for which one log warning stands for a setting with a value that is not valid. */
    public const int WARN_PERIOD = 3600;

    /** @var array<string, int> The warnings that this process knows of: cache key => the end of its period. */
    private static array $warned = [];

    public function getRules(): array
    {
        return [
            'transport' => ['required', Rule::in(self::TRANSPORTS)],
            'drafts' => ['boolean'],
            'liveEntries' => ['boolean'],
            'assets' => ['boolean'],
            'users' => ['boolean'],
            'showCarets' => ['boolean'],
            'sections' => [$this->scopeRule(...)],
            'entryTypes' => [$this->scopeRule(...)],
            'sites' => [$this->scopeRule(...)],
            'newSections' => ['boolean'],
            'excludedSections' => ['array', 'list'],
            'excludedEntryTypes' => ['array', 'list'],
            'authorColors' => ['boolean'],
            'softLocks' => ['boolean'],
            'anchoredComments' => ['boolean'],
            'softLockIdle' => ['integer', 'min:0', 'max:'.self::SOFT_LOCK_IDLE_MAX],
            'claims' => ['boolean'],
            'watchRole' => ['boolean'],
            'claimMaxTime' => ['integer', 'min:60', 'max:'.self::CLAIM_MAX_TIME_MAX],
            'maxEditors' => ['nullable', 'integer', 'min:1', 'max:'.self::MAX_EDITORS_MAX],
            'idleTimeout' => ['integer', 'min:0', 'max:'.self::IDLE_TIMEOUT_MAX],
            'removalTime' => ['integer', 'min:1', 'max:'.self::REMOVAL_TIME_MAX],
            // A quiet room never polls more often than an active one.
            'pollActive' => ['integer', 'min:100', 'max:60000', 'lte:pollQuiet'],
            'pollQuiet' => ['integer', 'min:100', 'max:60000'],
            'clientEventRate' => ['nullable', 'integer', 'min:1', 'max:1000'],
            'cacheStore' => ['nullable', 'string', Rule::in(array_keys((array) config('cache.stores', [])))],
            'clientHost' => ['nullable', 'string'],
            'clientPort' => ['nullable', 'integer', 'min:1', 'max:65535'],
            'clientScheme' => ['nullable', Rule::in(['http', 'https'])],
        ];
    }

    /**
     * Puts each setting that fails its rule back to its default value, and logs one warning for each
     * setting and value in WARN_PERIOD (warn()): sanitize() runs in each request.
     *
     * Craft validates the settings page only. The overrides from `config/craft/multiplayer.php` come in
     * without a check, and a bad value must not break the saves or turn on a transport that is not there.
     *
     * @return list<string> the names of the settings that went back to their default value
     */
    public function sanitize(): array
    {
        // At boot: check the values as they are, with no query for the sections (see validationData()).
        $this->checking = true;
        try {
            $this->validate();
        } finally {
            $this->checking = false;
        }
        $errors = $this->getFirstErrors();
        $this->clearErrors();

        $defaults = new self;
        // The values that are not valid, for warn().
        $values = [];
        foreach (array_keys($errors) as $name) {
            $values[$name] = $this->{$name};
            $this->{$name} = $defaults->{$name};
        }
        // pollActive must not be more than pollQuiet. When it still is after its own reset, pollQuiet
        // was too small: it goes back too.
        if ($this->pollActive > $this->pollQuiet) {
            $values['pollQuiet'] ??= $this->pollQuiet;
            $this->pollQuiet = $defaults->pollQuiet;
            $errors['pollQuiet'] ??= "The pollQuiet field must be greater than or equal to {$this->pollActive}.";
        }

        foreach ($errors as $name => $message) {
            self::warn($name, $values[$name] ?? null, $message);
        }

        $this->reset = $errors;

        return array_keys($errors);
    }

    /**
     * Logs the warning of a setting that is not valid, one time for each setting and value in
     * WARN_PERIOD, on all servers: the first request that adds the cache key logs. Without this, each
     * request writes the warning again.
     *
     * The key is in the app's default cache store, not in the plugin's `cacheStore`: that setting can be
     * the one that is not valid. A cache that fails must not break the request: this process then logs
     * the warning, one time in the period. The static list keeps an Octane worker (and the second
     * sanitize() of a request) from a cache request each time.
     */
    private static function warn(string $name, mixed $value, string $message): void
    {
        try {
            $print = md5(serialize($value));
        } catch (\Throwable) {
            $print = get_debug_type($value);
        }
        $key = "multiplayer:invalid-setting:$name:$print";
        $now = Carbon::now()->getTimestamp();
        if ((self::$warned[$key] ?? 0) > $now) {
            return;
        }
        self::$warned[$key] = $now + self::WARN_PERIOD;

        try {
            if (! Cache::store()->add($key, true, self::WARN_PERIOD)) {
                return;
            }
        } catch (\Throwable) {
            // No cache: the warning of this process is better than none.
        }
        Log::warning("[multiplayer] The setting \"$name\" is not valid ($message). The plugin uses the default value.");
    }

    /**
     * Forgets the warnings that this process knows of (the tests: one process runs many of them).
     *
     * @internal
     */
    public static function forgetWarnings(): void
    {
        self::$warned = [];
    }

    /**
     * The settings that sanitize() put back to their default value, for the diagnostics: name → the
     * message of the rule that the value failed.
     *
     * @return array<string, string>
     */
    public function resetSettings(): array
    {
        return $this->reset;
    }

    /**
     * The values for the settings page and for saving: the write lock as `'1'`, `'0'` or an environment
     * variable reference, as Craft's BooleanMenu expects (a config override can give a real boolean).
     * A scope list holds the UIDs that co-edit now: with $newSections, all but the excluded ones, so that
     * the settings page shows the new ones selected (not when sanitize() checks the values). An empty list
     * is `''`, because the project config drops an empty array, and the setting would be `'*'` again.
     * "All" is the list `['*']`: the checkboxes of the settings page read a list, and show nothing as
     * selected for a string. The setting can thus hold `'*'` or `['*']`: read it with scopeList().
     */
    public function validationData(): array
    {
        $data = parent::validationData();
        $data['writeLock'] = BooleanMenu::optionValue($this->writeLock);
        // A value that is not valid stays as it is, so that the rules see it.
        foreach (['sections', 'entryTypes', 'sites'] as $setting) {
            if (! self::isScope($this->{$setting})) {
                continue;
            }
            $list = self::scopeList($this->{$setting});
            $excluded = $this->checking ? null : $this->excluded($setting);
            if (is_array($list) && $excluded !== null) {
                $list = array_values(array_diff(self::uids($setting), $excluded));
            }
            $data[$setting] = match ($list) {
                [] => '',
                Choice::ALL_VALUE => [Choice::ALL_VALUE],
                default => $list,
            };
        }

        return $data;
    }

    /**
     * Tells if a scope setting (`sections`, `entryTypes`, `sites`) lets this UID co-edit: the setting is
     * `'*'`, or its list has the UID; with $newSections, sections and entry types that are not excluded.
     */
    public function inScope(string $setting, string $uid): bool
    {
        $list = self::scopeList($this->{$setting});
        if ($list === Choice::ALL_VALUE) {
            return true;
        }
        $excluded = $this->excluded($setting);

        return $excluded !== null ? ! in_array($uid, $excluded, true) : in_array($uid, $list, true);
    }

    /**
     * Sets the excluded lists for a save of the settings page: with a list, the sections and entry types
     * that exist now and are not selected; else none. Also without $newSections, so that a config file
     * that turns it on later keeps the admin's choice. A list that the config file sets, or whose excluded
     * list it sets, stays as it is.
     *
     * @param  array<string, mixed>  $overrides  the settings in config/craft/multiplayer.php
     */
    public function excludeUnselected(array $overrides = []): void
    {
        foreach (['sections' => 'excludedSections', 'entryTypes' => 'excludedEntryTypes'] as $setting => $excluded) {
            if (array_key_exists($setting, $overrides) || array_key_exists($excluded, $overrides)) {
                continue;
            }
            $list = self::scopeList($this->{$setting});
            $this->{$excluded} = is_array($list) ? array_values(array_diff(self::uids($setting), $list)) : [];
        }
    }

    /**
     * A scope setting as `'*'` or a list of UIDs. A list with `'*'` (the "All" checkbox) is `'*'`; an empty
     * value (no checkbox) is an empty list.
     *
     * @return '*'|list<string>
     */
    public static function scopeList(mixed $value): string|array
    {
        if ($value === Choice::ALL_VALUE || (is_array($value) && in_array(Choice::ALL_VALUE, $value, true))) {
            return Choice::ALL_VALUE;
        }

        return is_array($value) ? array_values(array_filter($value, is_string(...))) : [];
    }

    /**
     * The UIDs that exist now for a scope setting with an excluded list (`sections`, `entryTypes`).
     *
     * @return list<string>
     */
    public static function uids(string $setting): array
    {
        $all = match ($setting) {
            'sections' => Sections::getAllSections(),
            'entryTypes' => EntryTypes::getAllEntryTypes(),
        };

        return $all->pluck('uid')->map(strval(...))->values()->all();
    }

    /**
     * The excluded list of a scope setting when it decides ($newSections; sections and entry types), else null.
     *
     * @return list<string>|null
     */
    private function excluded(string $setting): ?array
    {
        if (! $this->newSections) {
            return null;
        }

        return match ($setting) {
            'sections' => $this->excludedSections,
            'entryTypes' => $this->excludedEntryTypes,
            default => null,
        };
    }

    /** A scope setting must be `'*'`, empty, or a list of UIDs. */
    private function scopeRule(string $attribute, mixed $value, Closure $fail): void
    {
        if (! self::isScope($value)) {
            $fail("The $attribute field must be '*' or a list of UIDs.");
        }
    }

    private static function isScope(mixed $value): bool
    {
        return $value === Choice::ALL_VALUE || $value === ''
            || (is_array($value) && array_is_list($value) && array_filter($value, fn (mixed $uid) => ! is_string($uid)) === []);
    }

    /** The write lock setting, with an environment variable resolved. Off only when it is clearly off. */
    public function writeLockEnabled(): bool
    {
        return Env::parseBoolean($this->writeLock) ?? true;
    }

    /**
     * Which kinds of rooms the settings turn on, whatever the transport: kind → on.
     *
     * @return array<string, bool>
     */
    public function roomKinds(): array
    {
        return array_map(fn (RoomKind $kind): bool => (bool) $this->{$kind->setting}, Rooms::kinds());
    }

    /** Tells if users may co-edit a room of this kind (see Rooms::kinds()). */
    public function allowsRoomKind(string $kind): bool
    {
        return $this->hasTransport() && ($this->roomKinds()[$kind] ?? false);
    }

    /** True when the transport is one of TRANSPORTS and not `off`. */
    public function hasTransport(): bool
    {
        return $this->transport !== 'off' && in_array($this->transport, self::TRANSPORTS, true);
    }
}
