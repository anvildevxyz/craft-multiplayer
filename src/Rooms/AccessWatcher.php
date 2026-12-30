<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Rooms;

use CraftCms\Cms\Element\Contracts\ElementInterface;
use Anvildev\Multiplayer\Multiplayer;
use Closure;
use CraftCms\Cms\Database\Table;
use CraftCms\Cms\Element\Events\ElementDeleted;
use CraftCms\Cms\Element\Events\ElementSaved;
use CraftCms\Cms\Entry\Elements\Entry;
use CraftCms\Cms\Entry\Events\EntryMovedToSection;
use CraftCms\Cms\Plugin\Events\PluginSettingsSaved;
use CraftCms\Cms\Support\Facades\UserPermissions;
use CraftCms\Cms\User\Elements\User;
use CraftCms\Cms\User\Events\UserAssignedToGroups;
use CraftCms\Cms\User\Events\UserEvent;
use CraftCms\Cms\User\Events\UserGroupDeletionApplying;
use CraftCms\Cms\User\Events\UserGroupPermissionsSaved;
use CraftCms\Cms\User\Events\UserPermissionsSaved;
use Illuminate\Support\Facades\DB;

use function Illuminate\Support\defer;

/**
 * Tells a room when a member may not be in it any more: their permissions or groups changed, a group
 * of theirs was deleted, or their account was suspended, deactivated or deleted (a locked user stays).
 * The room gets the server message `revoked` with the user's ID. That user's page stops live editing,
 * and the other members drop the user's messages: Reverb and Pusher stamp each client event with the
 * sender's user ID, which a member cannot fake. The HTTP relay also checks each member again while
 * they poll.
 *
 * A change that is not a change of one user runs the join check for every member of the rooms with a
 * recent join: a save of the plugin settings (a kind of room, the transport, the co-edit scope), an
 * entry with another entry type or section (the rooms of that entry, and for another section also the
 * rooms of the nested entries below it), and a deleted nested entry that had a room of its own.
 */
class AccessWatcher
{
    /** Users of a group whose memberships are read with one cache read. */
    private const int CHUNK = 500;

    public function __construct(
        private Rooms $rooms,
        private Memberships $memberships,
        private RoomMessages $messages,
        private RevokedUsers $revoked,
        private RecentJoins $joins,
    ) {}

    /** The plugin settings were saved: a kind of room, the transport or the co-edit scope can refuse members now. */
    public function settingsSaved(PluginSettingsSaved $event): void
    {
        if ($event->plugin instanceof Multiplayer) {
            $this->later(fn () => $this->checkRooms());
        }
    }

    /**
     * An entry has another entry type or section now: it can be out of the co-edit scope. The check
     * runs for the room of the entry in each site, or for the rooms of the shared draft.
     *
     * A nested entry on its own edit page belongs to the section of its top owner entry. So an entry in
     * another section also checks the rooms of the nested entries below it.
     */
    public function entryMoved(ElementSaved|EntryMovedToSection $event): void
    {
        $entry = $event instanceof ElementSaved ? $event->element : $event->entry;
        if (! $entry instanceof Entry || $entry->isProvisionalDraft || $entry->getIsRevision()
            || ($event instanceof ElementSaved && ($event->isNew || ! in_array('typeId', $entry->getDirtyAttributes(), true)))) {
            return;
        }
        [$kind, $id] = self::roomKey($entry);
        $rootId = $event instanceof EntryMovedToSection ? (int) ($entry->getCanonicalId() ?? $entry->id) : null;
        $this->later(function () use ($kind, $id, $rootId): void {
            $below = $rootId === null ? [] : $this->nestedRoomsBelow($rootId);
            $this->checkRooms(fn (array $room) => ($room[0] === $kind && $room[1] === $id) || isset($below["$room[0].$room[1]"]));
        });
    }

    /**
     * The element of a room does not exist any more (a deleted nested entry or its shared draft): the join
     * rule refuses every member of its rooms, so each of them gets `revoked`.
     */
    public function elementGone(Entry $entry): void
    {
        [$kind, $id] = self::roomKey($entry);
        $this->later(fn () => $this->checkRooms(fn (array $room) => $room[0] === $kind && $room[1] === $id));
    }

    /** @return array{string, int} The kind and the ID of the rooms of an entry or of a shared draft. */
    private static function roomKey(Entry $entry): array
    {
        return $entry->getIsDraft() ? [Rooms::DRAFT, (int) $entry->draftId] : [Rooms::ENTRY, (int) $entry->id];
    }

    /**
     * The rooms of the nested entries (and of their shared drafts) that have the entry as their root:
     * "kind.ID" => true. Only rooms with a recent join have members to check, so the owner walk runs
     * only for their elements that have a nested mark (ActiveRooms). One query for the drafts. Empty,
     * with no query, when no nested entry had a room.
     *
     * @return array<string, true>
     */
    private function nestedRoomsBelow(int $rootId): array
    {
        $marked = array_flip(app(ActiveRooms::class)->nestedIds());
        if ($marked === []) {
            return [];
        }
        $entries = $drafts = [];
        foreach ($this->joins->rooms() as $room) {
            [$kind, $id] = Rooms::parse($room) ?? [null, 0];
            if ($kind === Rooms::ENTRY && isset($marked[$id])) {
                $entries[$id] = true;
            } elseif ($kind === Rooms::DRAFT) {
                $drafts[$id] = true;
            }
        }
        // The element of each draft room: the nested mark has its element ID.
        $draftElements = $drafts === [] ? [] : DB::table(Table::ELEMENTS)->whereIn('draftId', array_keys($drafts))->whereIn('id', array_keys($marked))->pluck('draftId', 'id')->all();
        $rooms = [];
        foreach (array_keys($entries + $draftElements) as $id) {
            if (ActiveRooms::rootOf((int) $id) === $rootId) {
                $rooms[isset($draftElements[$id]) ? Rooms::DRAFT.'.'.$draftElements[$id] : Rooms::ENTRY.".$id"] = true;
            }
        }

        return $rooms;
    }

    /**
     * Checks each member of the rooms with a recent join (a page in a room has one, see RecentJoins).
     *
     * @param  (Closure(array{string, int, int}): bool)|null  $only  for the rooms that pass, by kind, ID and site ID
     */
    private function checkRooms(?Closure $only = null): void
    {
        $rooms = [];
        foreach ($this->joins->rooms() as $room) {
            $parts = Rooms::parse($room);
            if ($parts === null || ($only !== null && ! $only($parts))) {
                continue;
            }
            foreach (array_keys($this->joins->of($room)) as $userId) {
                $rooms[$userId][] = $room;
            }
        }
        // Not a user who left the room: the membership ends with an expel.
        foreach (array_chunk(array_keys($rooms), self::CHUNK) as $chunk) {
            foreach ($this->memberships->roomsOfMany($chunk) as $userId => $joined) {
                $this->check($userId, array_values(array_intersect($rooms[$userId], $joined)));
            }
        }
    }

    public function userChanged(UserPermissionsSaved|UserAssignedToGroups $event): void
    {
        $this->later(fn () => $this->check($event->userId));
    }

    public function groupPermissionsSaved(UserGroupPermissionsSaved $event): void
    {
        $this->later(fn () => $this->checkMany($this->usersOf($event->userGroupId)));
    }

    /**
     * A group is deleted: its users lose its permissions, and Craft sends no event for each user.
     * The users are read now, before the delete removes the group's user rows.
     */
    public function groupDeleting(UserGroupDeletionApplying $event): void
    {
        $userIds = $this->usersOf((int) $event->userGroup->id);
        $this->later(fn () => $this->checkMany($userIds));
    }

    /** Suspended or deactivated: out of every room. A locked user stays (see Rooms::isActive()). */
    public function blocked(UserEvent $event): void
    {
        $this->revokeEverywhere((int) $event->user->id);
    }

    /** A deleted user is out of every room. */
    public function deleted(ElementDeleted $event): void
    {
        if ($event->element instanceof User) {
            $this->revokeEverywhere((int) $event->element->id);
        }
    }

    /**
     * Checks each room that the user joined, with their access as it is now.
     *
     * @param  list<string>|null  $rooms  The user's rooms, when the caller read them already.
     */
    public function check(int $userId, ?array $rooms = null): void
    {
        $rooms ??= $this->memberships->roomsOf($userId);
        if ($rooms === []) {
            return;
        }

        // Craft keeps each user's permissions for the rest of the request, and a change of the user's
        // groups does not clear them (Users::assignUserToGroups). The check must see the stored ones.
        UserPermissions::reset();

        // Not the user status: blocked() revokes at a suspend or a deactivate, and this check can run in
        // another user's request, which cannot see an impersonation of this user.
        // A user that does not exist any more is out of every room.
        $user = User::find()->id($userId)->status(null)->one();
        foreach ($rooms as $room) {
            $parts = Rooms::parse($room);
            $access = $user instanceof User && $parts !== null ? $this->rooms->access($user, ...$parts, status: false) : null;
            if ($access === null || $this->policyChanged($user, $room, $access)) {
                $this->revoke($userId, $room);
            }
        }
    }

    /**
     * Tells if the user's protected fields in the room are other than at their join (MemberPolicies):
     * the other members still know the old ones. The page joins again with the new ones. A change of the
     * role (edit or watch) changes them too.
     *
     * @param  array{element: ElementInterface, role: string}  $access  Rooms::access()
     */
    private function policyChanged(User $user, string $room, array $access): bool
    {
        return app(MemberPolicies::class)->changed($room, (int) $user->id, Rooms::protectedPaths($user, $access['element'], $access['role']));
    }

    private function revoke(int $userId, string $room): void
    {
        // For the members who join later, and for the relay (see RevokedUsers).
        $this->revoked->expel($room, $userId, $this->memberships);
        $this->messages->send($room, ['t' => 'revoked', 'userId' => $userId]);
    }

    private function revokeEverywhere(int $userId): void
    {
        $this->later(function () use ($userId): void {
            foreach ($this->memberships->roomsOf($userId) as $room) {
                $this->revoke($userId, $room);
            }
        });
    }

    /**
     * Checks many users: one cache read for each chunk of users, and a check only for users who are in
     * rooms.
     *
     * @param  list<int>  $userIds
     */
    private function checkMany(array $userIds): void
    {
        foreach (array_chunk($userIds, self::CHUNK) as $chunk) {
            foreach ($this->memberships->roomsOfMany($chunk) as $userId => $rooms) {
                $this->check($userId, $rooms);
            }
        }
    }

    /** @return list<int> */
    private function usersOf(int $groupId): array
    {
        return array_map(intval(...), User::find()->groupId($groupId)->status(null)->ids());
    }

    /**
     * After the change is stored, and after the response. Also after a failed response, command or job:
     * the change is stored, so the check is always correct.
     */
    private function later(callable $fn): void
    {
        DB::afterCommit(fn () => defer($fn, always: true));
    }
}
