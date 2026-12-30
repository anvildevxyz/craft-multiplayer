<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Rooms;

use Anvildev\Multiplayer\Multiplayer;
use CraftCms\Cms\Database\Table;
use CraftCms\Cms\User\Contracts\CraftUser;
use CraftCms\Cms\User\Elements\User;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Gate;

/**
 * The entry index presence: the users who edit the entries of an index page now.
 *
 * It reads the active rooms from the RoomRegistry (one cached list for all index pages) and keeps the
 * rooms of the page's entries: the live entry room of an entry, and the rooms of its shared drafts. An
 * index that shows drafts has rows for the drafts too: a shared draft's room also goes to its own row.
 * Only rooms whose element the user may view count. The user is not in their own result, and watchers
 * (members with the role `watch`) are not in it.
 */
final class IndexPresence
{
    /** The most entries of one request (MAX_IDS in resources/js/index-presence.js): an index page with more rows sends its first ones. */
    public const int MAX_IDS = 500;

    public function __construct(private RoomRegistry $registry) {}

    /**
     * The users in the rooms of the entries: entry ID (an index row) → its users, the most recent first.
     * Each user: id, name, and url (the edit page of the room: the entry or the shared draft).
     *
     * @param  list<int>  $ids  the element IDs of the index rows
     * @return array<int, list<array{id: int, name: string, url: string}>>
     */
    public function of(CraftUser $user, array $ids): array
    {
        $wanted = array_flip($ids);
        $settings = Multiplayer::settings();
        $rooms = array_filter(
            $this->registry->rooms(),
            fn (array $room) => in_array($room['kind'], [Rooms::ENTRY, Rooms::DRAFT], true) && $settings->allowsRoomKind($room['kind']),
        );
        $drafts = $this->drafts(array_column(array_filter($rooms, fn (array $room) => $room['kind'] === Rooms::DRAFT), 'id'));

        $self = (int) $user->getCraftUserId();
        $gate = Gate::forUser($user);
        $found = [];
        $unknown = [];
        foreach ($rooms as $room) {
            // The rows of the room on this page: the entry, and for a shared draft also the draft's own row.
            $rows = $room['kind'] === Rooms::ENTRY ? [$room['id']] : ($drafts[$room['id']] ?? []);
            $rows = array_filter($rows, fn (int $id) => isset($wanted[$id]));
            // Watchers do not edit: the avatars say "… edits this entry".
            $members = array_filter($room['members'], fn (array $member) => $member['id'] !== $self && $member['role'] !== Rooms::WATCH);
            if ($rows === [] || $members === []) {
                continue;
            }
            $element = Rooms::elementOf($room['kind'], $room['id'], $room['siteId']);
            $url = $element?->getCpEditUrl();
            if ($url === null || ! $gate->allows('view', $element)) {
                continue;
            }
            foreach ($rows as $row) {
                foreach ($members as $member) {
                    // The registry lists the most recent room first: a user in two rooms links to that one.
                    $found[$row][$member['id']] ??= ['id' => $member['id'], 'name' => $member['name'], 'url' => $url];
                    if ($member['name'] === null) {
                        $unknown[] = $member['id'];
                    }
                }
            }
        }

        return $this->withNames($found, $unknown);
    }

    /**
     * The index rows of shared drafts: draft ID → the draft's element ID and its entry's ID.
     *
     * @param  list<int>  $draftIds
     * @return array<int, list<int>>
     */
    private function drafts(array $draftIds): array
    {
        if ($draftIds === []) {
            return [];
        }
        $rows = [];
        foreach (DB::table(Table::ELEMENTS)->whereIn('draftId', $draftIds)->whereNull('dateDeleted')->get(['id', 'draftId', 'canonicalId']) as $draft) {
            $rows[(int) $draft->draftId] = array_values(array_filter([(int) $draft->id, (int) $draft->canonicalId]));
        }

        return $rows;
    }

    /**
     * Fills in the names that the registry does not know (a WebSocket user without a recent join).
     *
     * @param  array<int, array<int, array{id: int, name: ?string, url: string}>>  $found
     * @param  list<int>  $unknown  the IDs of the users without a name
     * @return array<int, list<array{id: int, name: string, url: string}>>
     */
    private function withNames(array $found, array $unknown): array
    {
        $names = [];
        if ($unknown !== []) {
            foreach (User::find()->id(array_unique($unknown))->status(null)->all() as $account) {
                $names[(int) $account->id] = Rooms::member($account)['name'];
            }
        }

        return array_map(fn (array $users) => array_values(array_map(
            fn (array $user) => ['name' => $user['name'] ?? $names[$user['id']] ?? ''] + $user,
            $users,
        )), $found);
    }
}
