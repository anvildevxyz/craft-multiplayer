<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Rooms;

use Anvildev\Multiplayer\Activity\ClaimEnded;
use Anvildev\Multiplayer\Activity\MemberRemoved;
use Anvildev\Multiplayer\Activity\ModerationActivity;
use Anvildev\Multiplayer\Activity\SessionEnded;
use Anvildev\Multiplayer\Multiplayer;
use CraftCms\Cms\Element\Contracts\ElementInterface;
use CraftCms\Cms\Support\Facades\Activities;
use CraftCms\Cms\User\Contracts\CraftUser;
use CraftCms\Cms\User\Elements\User;
use Illuminate\Support\Facades\Gate;
use Illuminate\Support\Facades\Log;
use Throwable;

/**
 * The moderator actions (permission "Moderate live sessions"): end a session for everyone, remove one
 * member, end a member's claim of a field. The server sends the server message (RoomMessages), which
 * members cannot fake, and writes the action into Craft's activity log.
 */
final class Moderation
{
    public function __construct(private readonly RoomMessages $messages) {}

    /** Tells if the user may moderate: control panel access and the moderate permission (admins always). */
    public static function allows(CraftUser $user): bool
    {
        $gate = Gate::forUser($user);

        return $gate->allows('accessCp') && $gate->allows(Multiplayer::MODERATE_PERMISSION);
    }

    /**
     * Ends the session of a room: each member stops live editing and keeps the form's content. Returns
     * false when the message reached no path (RoomMessages::send()); then nothing changes and nothing
     * goes into the log.
     */
    public function end(CraftUser $moderator, string $room, ElementInterface $element): bool
    {
        // Each page in the room has a recent join (RecentJoins::RECENT). Read the joins before ended()
        // forgets them.
        $userIds = array_keys(app(RecentJoins::class)->of($room));
        if (! $this->messages->send($room, ['t' => 'ended', 'by' => Rooms::member($moderator)])) {
            return false;
        }
        // The users edit alone from here: a save of theirs does not store the room's state (SaveListener).
        $memberships = app(Memberships::class);
        foreach ($userIds as $userId) {
            $memberships->forget($userId, $room);
        }
        app(RoomRegistry::class)->ended($room);
        $this->log(new SessionEnded($moderator, $element, ['room' => $room]));

        return true;
    }

    /**
     * Removes a member from a room: the room gets `removed` with the user and the moderator, and the user
     * goes on the room's revoked list with the end of the removal time (the setting `removalTime`), so
     * the join rule refuses them and every member drops their messages. Returns false when the message
     * reached no path; then nothing changes.
     */
    public function remove(CraftUser $moderator, string $room, ElementInterface $element, User $user): bool
    {
        $userId = (int) $user->id;
        $by = Rooms::member($moderator);
        if (! $this->messages->send($room, ['t' => 'removed', 'userId' => $userId, 'by' => $by])) {
            return false;
        }
        $until = ActiveRooms::now() + 60 * Multiplayer::settings()->removalTime;
        app(RevokedUsers::class)->expel($room, $userId, app(Memberships::class), $until, $by);
        app(RoomRegistry::class)->forget($room);
        $this->log(new MemberRemoved($moderator, $element, ['room' => $room, 'userId' => $userId, 'user' => $user->getName()]));

        return true;
    }

    /**
     * Ends a member's claim of a field: the room gets `claim-ended` with the holder, the field key,
     * its scope and the claim's start (`since`, the holder's clock). Every page drops that claim, also
     * when the holder's awareness still has it; the holder's page releases it. Returns false when the
     * message reached no path; then nothing goes into the log.
     */
    public function endClaim(CraftUser $moderator, string $room, ElementInterface $element, int $userId, string $key, string $scope, int $since): bool
    {
        if (! $this->messages->send($room, ['t' => 'claim-ended', 'userId' => $userId, 'k' => $key, 'sc' => $scope, 'since' => $since, 'by' => Rooms::member($moderator)])) {
            return false;
        }
        $this->log(new ClaimEnded($moderator, $element, ['room' => $room, 'userId' => $userId, 'key' => $key, 'scope' => $scope]));

        return true;
    }

    /** The activity log, or Craft's log when the activity log fails. */
    private function log(ModerationActivity $activity): void
    {
        try {
            Activities::record($activity);
        } catch (Throwable $e) {
            report($e);
            Log::info('[multiplayer] '.class_basename($activity).' by user '.$activity->actor()?->id.': '.json_encode($activity->data()));
        }
    }
}
