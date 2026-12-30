<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Utilities;

use Anvildev\Multiplayer\Multiplayer;
use Anvildev\Multiplayer\Rooms\Moderation;
use Anvildev\Multiplayer\Rooms\RecentJoins;
use Anvildev\Multiplayer\Rooms\RoomRegistry;
use Anvildev\Multiplayer\Rooms\Rooms;
use CraftCms\Cms\Support\Facades\Sites;
use CraftCms\Cms\Support\Url;
use CraftCms\Cms\User\Contracts\CraftUser;
use CraftCms\Cms\User\Elements\User;
use CraftCms\Cms\Utility\Utility;
use Illuminate\Support\Carbon;
use Override;

use function CraftCms\Cms\currentUser;
use function CraftCms\Cms\t;
use function CraftCms\Cms\template;

/**
 * The "Live sessions" utility: the active rooms with their element, members, roles, transports and the
 * time when the server last saw them, and the relay load. The RoomRegistry gives the data. Moderators end a session or remove a
 * member here, with forms that post to the moderator actions (ModerationController).
 *
 * Only moderators see it (canView()): Craft's own permission for the utility does not count. A moderator
 * who is no admin sees only the rooms of elements that they may view.
 */
class LiveSessions extends Utility
{
    /** The results of a moderator action in the utility's URL (ModerationController::run()). */
    public const string ENDED = 'ended';

    public const string REMOVED = 'removed';

    public const string FAILED = 'failed';

    /** The URL of the utility, with the result of a moderator action. */
    public static function url(string $result): string
    {
        return Url::cpUrl('utilities/'.self::id(), ['multiplayer' => $result]);
    }

    #[Override]
    public static function id(): string
    {
        return 'multiplayer-live-sessions';
    }

    #[Override]
    public static function displayName(): string
    {
        return t('Live sessions', category: 'multiplayer');
    }

    #[Override]
    public static function icon(): string
    {
        return 'users';
    }

    /** Tells if the user may see the utility. Multiplayer::boot() gives this rule to Craft's utility check. */
    public static function canView(CraftUser $user): bool
    {
        return Moderation::allows($user);
    }

    #[Override]
    public static function contentHtml(): string
    {
        $user = currentUser();
        $rooms = $user === null ? [] : app(RoomRegistry::class)->rooms();
        // Only an admin removes an admin (ModerationController). So for a moderator who is no admin: the
        // admins among the members, who get no "Remove".
        $ids = array_merge(...array_map(fn (array $room) => array_column($room['members'], 'id'), $rooms));
        $admins = $user === null || $user->isAdmin() || $ids === [] ? [] : User::find()->id(array_unique($ids))->admin()->status(null)->ids();
        $rows = [];
        $shown = [];
        foreach ($rooms as $room) {
            $row = self::row($room, $user, $admins);
            if ($row !== null) {
                $rows[] = $row;
                $shown[] = $room;
            }
        }

        return template('multiplayer/_live-sessions', [
            'rooms' => $rows,
            // Only from the rooms that the user may see.
            'relayLoad' => array_sum(array_column($shown, 'relayRequests')),
            'transport' => Multiplayer::settings()->transport,
            'estimated' => in_array(true, array_column($shown, 'estimated'), true),
            'recentMinutes' => intdiv(RecentJoins::RECENT, 60),
            'result' => match (request()->query('multiplayer')) {
                self::ENDED => ['success', t('The live session ended. Its members edit alone.', category: 'multiplayer')],
                self::REMOVED => ['success', t('The member was removed from the live session.', category: 'multiplayer')],
                self::FAILED => ['warning', t('The action did not work. The list shows the current state. Try again.', category: 'multiplayer')],
                default => null,
            },
        ]);
    }

    /**
     * One room for the template: its element (title and edit URL, when it still exists), kind, site, the
     * members and the time when the server last saw them, as text. Null for a room that the user may not see: an
     * element that they may not view, or (for a user who is no admin) an element that does not exist.
     *
     * @param  array<string, mixed>  $room
     * @param  list<int>  $admins  the admins among the members, when the user is no admin
     * @return array<string, mixed>|null
     */
    private static function row(array $room, CraftUser $user, array $admins): ?array
    {
        $element = Rooms::elementOf($room['kind'], $room['id'], $room['siteId']);
        // The same rule as the moderator actions (ModerationController::room()).
        if ($element === null ? ! $user->isAdmin() : ! Rooms::mayView($user, $element)) {
            return null;
        }
        // The moderator actions need the element. A moderator does not remove themselves.
        $canRemove = fn (array $member) => $element !== null && (int) $member['id'] !== (int) $user->getCraftUserId() && ! in_array($member['id'], $admins, false);

        return [
            'room' => $room['room'],
            'kind' => $room['kind'],
            'title' => $element !== null ? (string) ($element->title ?? $element) : null,
            'url' => $element?->getCpEditUrl(),
            'site' => $room['kind'] === Rooms::USER ? null : Sites::getSiteById($room['siteId'])?->getName(),
            'members' => array_map(fn (array $member) => $member + ['ago' => self::ago($member['seen']), 'canRemove' => $canRemove($member)], $room['members']),
            'canEnd' => $element !== null,
            'ago' => self::ago($room['seen']),
        ];
    }

    private static function ago(?int $time): ?string
    {
        return $time === null ? null : Carbon::createFromTimestamp($time)->diffForHumans();
    }
}
