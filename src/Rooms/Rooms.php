<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Rooms;

use Anvildev\Multiplayer\Multiplayer;
use CraftCms\Cms\Cms;
use CraftCms\Cms\Asset\Elements\Asset;
use CraftCms\Cms\Auth\Impersonation;
use CraftCms\Cms\Database\Table;
use CraftCms\Cms\Element\Contracts\ElementInterface;
use CraftCms\Cms\Element\Contracts\NestedElementInterface;
use CraftCms\Cms\Entry\Elements\Entry;
use CraftCms\Cms\User\Contracts\CraftUser;
use CraftCms\Cms\User\Elements\User;
use Illuminate\Contracts\Broadcasting\Broadcaster;
use Illuminate\Contracts\Auth\Access\Gate as GateContract;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Gate;
use WeakMap;

/**
 * The co-editing rooms: one presence channel for each document that users edit together.
 *
 *   presence-multiplayer.draft.{draftId}.{siteId}   a shared draft
 *   presence-multiplayer.entry.{entryId}.{siteId}   a live entry
 *   presence-multiplayer.asset.{assetId}.{siteId}   an asset
 *   presence-multiplayer.user.{userId}.1            a user (not localized: one room for all sites)
 *   presence-multiplayer.diagnostics.{userId}       the test room of an admin (testRoom())
 *
 * Members send Yjs updates to each other as client events (whispers). The broadcaster relays client
 * events from every member and the server never sees them, so the join check is the only access control.
 *
 * A user may join when all of these are true:
 *   - the settings allow rooms of this kind, and an entry is in the co-edit scope (CoEditScope)
 *   - an entry: the user has the co-edit permission of its section (CoEditScope::permits())
 *   - the user may access the control panel and has the "co-edit" permission (admins always have it)
 *   - the user may save the draft or the entry (Craft's own policy)
 *
 * With the `watchRole` setting on, a user who may only view the element joins as a watcher: the
 * user has the "Watch live sessions" permission and Craft's `view` permission of the element (not for a
 * user account). A watcher's member data has the role `watch` and every field protected: the watcher's
 * page writes nothing, the other members drop every document update of a watcher, and the HTTP relay
 * refuses them. Other members have the role `edit`.
 *
 * The field layout's conditions do not block the join. A field (also a native field such as Title) that
 * a user condition hides from the user, or that an edit condition makes read-only for the user, is a
 * protected field: the member's presence data names it (FieldPolicy), and the member's page never
 * writes to it.
 */
class Rooms
{
    public const string DRAFT = 'draft';

    public const string ENTRY = 'entry';

    public const string ASSET = 'asset';

    public const string USER = 'user';

    /** The role of a member who may change the content. */
    public const string EDIT = 'edit';

    /** The role of a member who only watches. */
    public const string WATCH = 'watch';

    /** The reasons of a refused join (admit()): the room is full, or any other reason. */
    public const string FULL = 'full';

    public const string REFUSED = 'refused';

    /** The answer of keep() for a user who has access, but whose page must join again. */
    public const string REJOIN = 'rejoin';

    /** The protected fields of a watcher: every field, on the page and in each slideout. */
    public const array WATCHER_PATHS = ['**' => FieldPolicy::READONLY, FieldPolicy::SLIDEOUT.'**' => FieldPolicy::READONLY];

    /**
     * The test room of the "Test connection" button: the browser checks (browser-checks.js) send a message
     * from one connection to another in it. Only the admin whose ID it has may join, and the join records
     * nothing. It is not an element's room, so parse() and owns() refuse its name; split() takes it (the
     * channel auth and the relay, nothing else), and only admit() lets a user in.
     */
    public const string TEST = 'diagnostics';

    /** @var array<string, RoomKind>|null */
    private static ?array $kinds = null;

    /** @var WeakMap<Broadcaster, true> */
    private WeakMap $registered;

    public function __construct()
    {
        $this->registered = new WeakMap;
    }

    /**
     * The kinds of rooms: the one place that knows them. A new kind of element whose members edit one
     * form together (no drafts) needs only an entry here; it joins with Craft's `save` policy.
     *
     * @return array<string, RoomKind>
     */
    public static function kinds(): array
    {
        return self::$kinds ??= [
            self::DRAFT => new RoomKind(self::DRAFT, Entry::class, 'drafts', shared: true),
            self::ENTRY => new RoomKind(self::ENTRY, Entry::class, 'liveEntries', provisional: true),
            self::ASSET => new RoomKind(self::ASSET, Asset::class, 'assets'),
            // Users are not localized: one room for all sites.
            self::USER => new RoomKind(self::USER, User::class, 'users', site: 1),
        ];
    }

    /**
     * The kind of the room of a saved canonical element (not of a shared draft), or null when elements of
     * its type have no room.
     */
    public static function kindOf(ElementInterface $element): ?RoomKind
    {
        foreach (self::kinds() as $kind) {
            if (! $kind->shared && $element instanceof $kind->elementType) {
                return $kind;
            }
        }

        return null;
    }

    /** Tells if the element is a nested element: an entry of a Matrix or CKEditor field, with an owner. */
    public static function isNested(ElementInterface $element): bool
    {
        return $element instanceof NestedElementInterface && $element->getPrimaryOwnerId() !== null;
    }

    /** The room of a canonical element of this kind. */
    public static function roomOf(RoomKind $kind, ElementInterface $element): string
    {
        return self::name($kind->name, (int) $element->id, $kind->site ?? (int) $element->siteId);
    }

    /**
     * The room whose values a save of this element changes: the room of a shared (not provisional) draft,
     * else the canonical element's room. Null when elements of its type have no room, or the settings
     * turn its kind off.
     */
    public static function roomOfElement(ElementInterface $element): ?string
    {
        if ($element->getIsDraft()) {
            if (! $element instanceof Entry || $element->isProvisionalDraft || ! $element->draftId || ! Multiplayer::settings()->allowsRoomKind(self::DRAFT)) {
                return null;
            }

            return self::name(self::DRAFT, (int) $element->draftId, (int) $element->siteId);
        }

        $kind = self::kindOf($element);

        return $kind !== null && Multiplayer::settings()->allowsRoomKind($kind->name) ? self::roomOf($kind, $element) : null;
    }

    /**
     * The rooms whose pages show a root element: its own room (of a draft that was never published: its
     * draft room) and the rooms of its shared (not provisional) drafts, as the settings allow them.
     *
     * @return list<string>
     */
    public static function roomsShowing(ElementInterface $element): array
    {
        $rooms = array_filter([self::roomOfElement($element)]);
        if ($element->getIsDraft()) {
            return array_values($rooms);
        }
        if (Multiplayer::settings()->allowsRoomKind(self::DRAFT)) {
            $drafts = DB::table(Table::ELEMENTS.' as e')->join(Table::DRAFTS.' as d', 'd.id', '=', 'e.draftId')
                ->where('e.canonicalId', $element->id)->whereNull('e.dateDeleted')->where('d.provisional', false)->pluck('d.id');
            foreach ($drafts as $draftId) {
                $rooms[] = self::name(self::DRAFT, (int) $draftId, (int) $element->siteId);
            }
        }

        return array_values($rooms);
    }

    /** Tells if a channel name, with or without its `presence-` prefix, is a co-editing room (not the test room). */
    public static function owns(string $channel): bool
    {
        return self::parse($channel) !== null;
    }

    /** The test room of an admin (see TEST). */
    public static function testRoom(int $userId): string
    {
        return 'multiplayer.'.self::TEST.".$userId";
    }

    /**
     * parse(), and also the test room (TEST, the user ID, site 0). Only the channel auth and the relay
     * take the test room.
     *
     * @return array{0: string, 1: int, 2: int}|null
     */
    public static function split(string $channel): ?array
    {
        return self::parse($channel)
            ?? (preg_match('/^(?:presence-)?multiplayer\.'.self::TEST.'\.([1-9]\d{0,9})$/', $channel, $match) ? [self::TEST, (int) $match[1], 0] : null);
    }

    /** The room name (without the `presence-` prefix). parse() splits it again. */
    public static function name(string $kind, int $id, int $siteId): string
    {
        return "multiplayer.$kind.$id.$siteId";
    }

    /**
     * Splits a room name, with or without the `presence-` prefix, into its kind, element ID and site ID.
     *
     * @return array{0: string, 1: int, 2: int}|null
     */
    public static function parse(string $channel): ?array
    {
        $kinds = implode('|', array_map(preg_quote(...), array_keys(self::kinds())));
        if (! preg_match("/^(?:presence-)?multiplayer\\.($kinds)\\.([1-9]\\d{0,9})\\.([1-9]\\d{0,9})$/", $channel, $match)) {
            return null;
        }

        return [$match[1], (int) $match[2], (int) $match[3]];
    }

    /** Tells if the user may view the element: the rule for the moderator actions and the Live sessions utility. */
    public static function mayView(CraftUser $user, ElementInterface $element): bool
    {
        return Gate::forUser($user)->allows('view', $element);
    }

    /**
     * The element whose values a room edits: the shared draft, or the canonical element. Null when it
     * does not exist (any more).
     */
    public static function elementOf(string $kind, int $id, int $siteId): ?ElementInterface
    {
        $room = self::kinds()[$kind] ?? null;
        if ($room === null) {
            return null;
        }
        $query = $room->elementType::find()->status(null);
        $query = $room->shared ? $query->draftId($id) : $query->id($id);
        $element = ($room->site === null ? $query->siteId($siteId) : $query)->one();

        return $element instanceof ElementInterface ? $element : null;
    }

    /** Registers the rooms' channel callbacks with a broadcaster, once for each broadcaster. */
    public function register(Broadcaster $broadcaster): void
    {
        if (isset($this->registered[$broadcaster]) || ! method_exists($broadcaster, 'channel')) {
            return;
        }

        $this->registered[$broadcaster] = true;
        $options = ['guards' => [Cms::config()->security->getAuthGuard()]];

        foreach (array_keys(self::kinds()) as $kind) {
            $broadcaster->channel(
                "multiplayer.$kind.{id}.{siteId}",
                fn (mixed $user, string $id, string $siteId) => $this->join($user, $kind, (int) $id, (int) $siteId),
                $options,
            );
        }
        $broadcaster->channel(
            'multiplayer.'.self::TEST.'.{id}',
            fn (mixed $user, string $id) => $this->join($user, self::TEST, (int) $id, 0),
            $options,
        );
    }

    /**
     * Returns the presence member data when the user may join the room, or false. Records the join
     * (see admit()).
     *
     * The member data also has the user's protected fields (`protected`: path → kind, see FieldPolicy)
     * and role (`role`: `edit` or `watch`). The server sets them, as the ID and the name: the other
     * members trust them.
     *
     * @return array{id: int, name: string, protected: array<string, string>, role: string}|false
     */
    public function join(mixed $user, string $kind, int $id, int $siteId): array|false
    {
        $joined = $this->admit($user, $kind, $id, $siteId);

        return is_array($joined) ? $joined : false;
    }

    /**
     * join() with the reason of a refusal: FULL when the room is full, else REFUSED. The
     * controllers tell the page why; the broadcaster's channel callback uses join().
     *
     * A join records the user's membership (Memberships), the room's root element and, for a nested
     * entry on its own edit page, the nested element (ActiveRooms), the recent join (RecentJoins) and the
     * user's protected fields (MemberPolicies), and takes the user off the room's revoked list
     * (RevokedUsers).
     *
     * @return array{id: int, name: string, protected: array<string, string>, role: string}|string
     */
    public function admit(mixed $user, string $kind, int $id, int $siteId): array|string
    {
        if ($kind === self::TEST) {
            return $this->mayTest($user, $id) ? self::member($user) + ['protected' => [], 'role' => self::EDIT] : self::REFUSED;
        }

        $access = $this->access($user, $kind, $id, $siteId);
        if ($access === null) {
            return self::REFUSED;
        }

        /** @var CraftUser $user */
        $userId = (int) $user->getCraftUserId();
        $room = self::name($kind, $id, $siteId);
        if ($this->refusesAsFull($userId, $room, $access['role'])) {
            return self::FULL;
        }
        // The user has access again: off the room's revoked list (see RevokedUsers). Not while a
        // moderator's removal lasts.
        if (! app(RevokedUsers::class)->readmit($room, $userId)) {
            return self::REFUSED;
        }

        return $this->record($user, $room, $access, self::protectedPaths($user, $access['element'], $access['role']));
    }

    /**
     * The join rule for a page that does not join now: its heartbeat, and its check before a join
     * (rooms/keep). As admit(), but it never takes the user off the room's revoked list: only a join
     * does that, because a page that stays subscribed keeps its presence data. REJOIN, and nothing is
     * recorded: the user has access but is on the list (a removed user gets REFUSED), or $known, the
     * protected fields that the page (or the user's last join) has, are not the user's fields now.
     *
     * @param  array<string, string>|null  $known
     * @return array{id: int, name: string, protected: array<string, string>, role: string}|string
     */
    public function keep(CraftUser $user, string $kind, int $id, int $siteId, ?array $known): array|string
    {
        $access = $this->access($user, $kind, $id, $siteId);
        if ($access === null) {
            return self::REFUSED;
        }
        $userId = (int) $user->getCraftUserId();
        $room = self::name($kind, $id, $siteId);
        if ($this->refusesAsFull($userId, $room, $access['role'])) {
            return self::FULL;
        }
        $revoked = app(RevokedUsers::class);
        if ($revoked->has($room, $userId)) {
            return $revoked->removal($room, $userId) !== null ? self::REFUSED : self::REJOIN;
        }
        $protected = self::protectedPaths($user, $access['element'], $access['role']);
        if ($known !== null && $known !== $protected) {
            return self::REJOIN;
        }

        return $this->record($user, $room, $access, $protected);
    }

    /**
     * Records that the user is in the room (see admit()), and gives the member's data. REFUSED when a
     * removal or a revoke came at the same moment.
     *
     * @param  array{element: ElementInterface, role: string}  $access
     * @param  array<string, string>  $protected
     * @return array{id: int, name: string, protected: array<string, string>, role: string}|string
     */
    private function record(CraftUser $user, string $room, array $access, array $protected): array|string
    {
        $userId = (int) $user->getCraftUserId();
        $memberships = app(Memberships::class);
        $memberships->record($userId, $room);
        // A removal or revoke that came during this join: the record above must not undo it.
        if (app(RevokedUsers::class)->has($room, $userId)) {
            $memberships->forget($userId, $room);

            return self::REFUSED;
        }
        // The write lock runs only for elements that have a room (see ActiveRooms, EntryWriteLock). A
        // nested element gets the save messages only with a mark of its own.
        $element = $access['element'];
        app(ActiveRooms::class)->mark(ActiveRooms::rootOf((int) $element->getCanonicalId()), self::isNested($element) ? (int) $element->id : null);
        // The room registry finds the rooms and the WebSocket members' data here (see RecentJoins). The
        // role: watchers do not count toward the editor limit.
        $member = self::member($user) + ['role' => $access['role']];
        app(RecentJoins::class)->record($room, $userId, $member);
        app(MemberPolicies::class)->remember($room, $userId, $protected);

        return $member + ['protected' => $protected];
    }

    /**
     * The test room (TEST) has no element: only the admin whose ID it has may join it, with the control
     * panel and an active account.
     */
    private function mayTest(mixed $user, int $id): bool
    {
        return $user instanceof CraftUser && (int) $user->getCraftUserId() === $id && $user->isAdmin()
            && self::isActive($user) && Gate::forUser($user)->allows('accessCp');
    }

    /**
     * isFull(), for a join check. The room registry's list can be some seconds old, so a full room is
     * read again: a second tab of a member who joined a moment ago must get in. A user whom the full
     * room refuses has no page in it: the user edits alone, and is not a member any more (Memberships),
     * so their saves are outside changes for the room.
     */
    private function refusesAsFull(int $userId, string $room, string $role): bool
    {
        if (! $this->isFull($userId, $room, $role)) {
            return false;
        }
        app(RoomRegistry::class)->forget($room);
        if (! $this->isFull($userId, $room, $role)) {
            return false;
        }
        app(Memberships::class)->forget($userId, $room);

        return true;
    }

    /**
     * Tells if the room is full for the user: the setting `maxEditors` has a limit, the user would
     * join as an editor, and the room has that many editors (RoomRegistry) without the user. The limit
     * counts users, not tabs: a user who is in the room already (another tab) always gets in. Watchers do
     * not count, and a watcher always gets in.
     */
    private function isFull(int $userId, string $room, string $role): bool
    {
        $limit = Multiplayer::settings()->maxEditors;
        if ($limit === null || $role !== self::EDIT) {
            return false;
        }
        $editors = 0;
        foreach (app(RoomRegistry::class)->members($room) as $member) {
            if ($member['id'] === $userId) {
                return false;
            }
            if ($member['role'] !== self::WATCH) {
                $editors++;
            }
        }

        return $editors >= $limit;
    }

    /**
     * Tells if the user may watch at all: the watch role is on, and the user has the "Watch live
     * sessions" permission. The element's own rules are in access().
     */
    public static function mayWatchAny(CraftUser $user, ?GateContract $gate = null): bool
    {
        return Multiplayer::settings()->watchRole && ($gate ?? Gate::forUser($user))->allows(Multiplayer::WATCH_PERMISSION);
    }

    /**
     * Tells the read-only edit page of an element that the user may watch (CoEditScope::payload()):
     * mayWatchAny(), and an element with a room that is not a user account. The join rule checks the rest.
     */
    public static function mayWatchPage(CraftUser $user, ElementInterface $element): bool
    {
        return self::mayWatchAny($user) && ! in_array(self::kindOf($element)?->name, [null, self::USER], true);
    }

    /**
     * The protected fields of a member (see FieldPolicy): a watcher has every field protected.
     *
     * @return array<string, string>
     */
    public static function protectedPaths(CraftUser $user, ElementInterface $element, string $role): array
    {
        return $role === self::WATCH ? self::WATCHER_PATHS : app(FieldPolicy::class)->protectedPaths($user, $element);
    }

    /**
     * The room's element when the user may edit in the room now (not as a watcher: see access()), else
     * null. Records nothing.
     */
    public function editable(mixed $user, string $kind, int $id, int $siteId): ?ElementInterface
    {
        $access = $this->access($user, $kind, $id, $siteId);

        return $access !== null && $access['role'] === self::EDIT ? $access['element'] : null;
    }

    /**
     * Tells if the user may be in the room now, as a member who edits (`edit`) or as a watcher (`watch`),
     * and records nothing. Returns the room's element (elementOf()) and the role, or null when the user
     * may not join. Only admit() takes the test room (TEST).
     *
     * $status: check the user status (isActive()). It reads the request, because the user whom an admin
     * impersonates may have any status. A check for another user than the signed-in one (AccessWatcher)
     * passes false: it cannot see that user's impersonation, and the status events revoke on their own.
     *
     * @return array{element: ElementInterface, role: string}|null
     */
    public function access(mixed $user, string $kind, int $id, int $siteId, bool $status = true): ?array
    {
        $room = self::kinds()[$kind] ?? null;
        if ($room === null || ! $user instanceof CraftUser || ! Multiplayer::settings()->allowsRoomKind($kind)) {
            return null;
        }

        // An element that is not localized has one room, in its fixed site.
        if ($room->site !== null && $siteId !== $room->site) {
            return null;
        }

        if ($status && ! self::isActive($user)) {
            return null;
        }

        $gate = Gate::forUser($user);
        if (! $gate->allows('accessCp')) {
            return null;
        }

        // A room edits a canonical element or a shared draft. Never a revision, and never a provisional
        // draft: that is one user's private autosave. elementOf() finds no such element; this check keeps
        // the rule in the join rule itself.
        $element = self::elementOf($kind, $id, $siteId);
        if (! $element instanceof $room->elementType || $element->getIsRevision()
            || ($room->shared ? $element->isProvisionalDraft : $element->getIsDraft())
            || ! CoEditScope::allows($element, $siteId)) {
            return null;
        }

        // Craft's `save` policy: a member's edits reach the element through the other members' saves, so
        // a member must be someone who may save it. For a draft, Craft's policy also checks the site and,
        // for a draft that another user made, the "save peer drafts" permission.
        $maySave = $gate->allows('save', $element);
        $mayEdit = $maySave && $gate->allows(Multiplayer::PERMISSION) && CoEditScope::permits($user, $element)
            && (! $element instanceof User || $this->mayShareAccount($user, $gate, $element));
        $role = match (true) {
            $mayEdit => self::EDIT,
            ! $maySave && $this->mayWatch($user, $gate, $element) => self::WATCH,
            default => null,
        };

        return $role === null ? null : ['element' => $element, 'role' => $role];
    }

    /**
     * A watcher: the watch role is on, and the user has the "Watch live sessions" permission and
     * may view the element. Not a user account (private data). A user who may save the element is never
     * a watcher (see access()): that user edits alone, as without the watch role.
     */
    private function mayWatch(CraftUser $user, GateContract $gate, ElementInterface $element): bool
    {
        return ! $element instanceof User && self::mayWatchAny($user, $gate) && $gate->allows('view', $element);
    }

    /**
     * Craft's rule for a signed-in user (AuthenticateCraftSession): a user who is suspended, deactivated or
     * pending is out; a locked user stays (a lock comes from failed logins, often by another person). The
     * user whom an admin impersonates in this request can have any status.
     */
    private static function isActive(CraftUser $user): bool
    {
        if ($user->asElement()->getStatus() === User::STATUS_ACTIVE) {
            return true;
        }

        return self::signedIn()?->getCraftUserId() === $user->getCraftUserId() && app(Impersonation::class)->isImpersonating();
    }

    /** The signed-in user on Craft's auth guard, or null: a console command or a queue job has none. */
    public static function signedIn(): ?CraftUser
    {
        $user = auth(Cms::config()->security->getAuthGuard())->user();

        return $user instanceof CraftUser ? $user : null;
    }

    /**
     * A user account: the account owner, or a user administrator. An admin's account: the admin, or
     * another admin.
     *
     * Craft's save policy also lets anyone with `editUsers` save another account. But the form's values
     * are saved with the rights of the member who clicks Save: a member with only `editUsers` could type
     * an email into an administrator's form, and that administrator's save would store it. Only
     * someone who may change those values themself (`administrateUsers`) may share the form.
     */
    private function mayShareAccount(CraftUser $user, GateContract $gate, User $account): bool
    {
        if ((int) $user->getCraftUserId() === (int) $account->id) {
            return true;
        }

        return $account->admin ? (bool) $user->asElement()->admin : $gate->allows('administrateUsers');
    }

    /**
     * A user as a room member: the presence member data, and the `by` of server messages. The name is
     * Craft's name of the user: the full name, or the username when the user has no full name. Two
     * members with the same first name stay apart. `short` is the first name (else the username): the
     * name tag of a caret shows it, because a full name covers too much text there.
     *
     * @return array{id: int, name: string, short: string}
     */
    public static function member(CraftUser $user): array
    {
        $person = $user->asElement();

        return [
            'id' => (int) $user->getCraftUserId(),
            'name' => $person->getName(),
            'short' => (string) ($person->getFriendlyName() ?: $person->getName()),
        ];
    }
}
