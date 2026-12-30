<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Http;

use Anvildev\Multiplayer\Rooms\Memberships;
use Anvildev\Multiplayer\Rooms\Moderation;
use Anvildev\Multiplayer\Rooms\Rooms;
use Anvildev\Multiplayer\Utilities\LiveSessions;
use Closure;
use CraftCms\Cms\Element\Contracts\ElementInterface;
use CraftCms\Cms\User\Contracts\CraftUser;
use CraftCms\Cms\User\Elements\User;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\HttpKernel\Exception\HttpException;

/**
 * The moderator actions, from the presence bar (JSON) and the forms of the Live sessions utility (behind
 * Moderator middleware). A moderator acts only on the rooms of elements that they may view: 404 for a room whose
 * element they cannot see or that does not exist. 503 when the server could not send the server message
 * (RoomMessages::send()).
 */
class ModerationController
{
    /** The longest field key of a claim (a deep path in nested entries stays far below it). */
    private const int KEY_MAX = 1000;

    public function end(Request $request, Moderation $moderation): Response
    {
        return self::run($request, LiveSessions::ENDED, function () use ($request, $moderation): bool {
            [$room, $element] = self::room($request);

            return $moderation->end(RoomRequest::user(), $room, $element);
        });
    }

    public function remove(Request $request, Moderation $moderation): Response
    {
        return self::run($request, LiveSessions::REMOVED, function () use ($request, $moderation): bool {
            $moderator = RoomRequest::user();
            [$room, $element] = self::room($request);
            // A moderator does not remove themselves: "End session" or the page's own leave does that.
            $user = self::otherMember($request, $room, $moderator);

            return $moderation->remove($moderator, $room, $element, $user);
        });
    }

    /**
     * Ends a member's claim of a field, from the claim control (JSON). `userId`: the holder; `key`:
     * the field key (locks.js); `scope`: `page`, or `element:{id}` for a slideout; `since`: the claim's
     * start in the holder's clock (its `since` in the awareness), the same on every page: each page
     * ignores that holder's claims of the field that started at or before it. The server does not know
     * the claims (they are in the members' awareness): every page checks the message against its own.
     */
    public function endClaim(Request $request, Moderation $moderation): JsonResponse
    {
        $moderator = RoomRequest::user();
        [$room, $element] = self::room($request);
        $user = self::otherMember($request, $room, $moderator);
        $key = $request->input('key');
        $scope = $request->input('scope');
        $since = filter_var($request->input('since'), FILTER_VALIDATE_INT, ['options' => ['min_range' => 0]]);
        abort_if(! is_string($key) || $key === '' || strlen($key) > self::KEY_MAX || $since === false, 422);
        abort_unless(is_string($scope) && preg_match('/^(?:page|element:\d+)$/', $scope) === 1, 422);
        abort_unless($moderation->endClaim($moderator, $room, $element, (int) $user->id, $key, $scope, $since), 503);

        return new JsonResponse(['ok' => true]);
    }

    /**
     * The presence bar sends JSON: `{ok: true}`, 503 when the server could not send the message, or the status of
     * a refusal. A form of the Live sessions utility goes back to the utility with the result in
     * the URL (these routes keep no session, so a flash message would be lost): $result, or
     * LiveSessions::FAILED for any refusal or failure. The list then shows the new state.
     *
     * @param  Closure(): bool  $action
     */
    private static function run(Request $request, string $result, Closure $action): Response
    {
        if ($request->isJson()) {
            abort_unless($action(), 503);

            return new JsonResponse(['ok' => true]);
        }
        try {
            $done = $action();
        } catch (HttpException) {
            $done = false;
        }

        return redirect(LiveSessions::url($done ? $result : LiveSessions::FAILED));
    }

    /**
     * The other member of the request's `userId`: 422 for no user, a user who is not a member of the room
     * (Memberships: any transport), or the moderator themselves. Only an admin acts on an admin (403).
     */
    private static function otherMember(Request $request, string $room, CraftUser $moderator): User
    {
        $userId = filter_var($request->input('userId'), FILTER_VALIDATE_INT);
        abort_if($userId === false || $userId === (int) $moderator->getCraftUserId(), 422);
        $user = User::find()->id($userId)->status(null)->one();
        abort_unless($user instanceof User && app(Memberships::class)->has($userId, $room), 422);
        abort_if($user->admin && ! $moderator->isAdmin(), 403);

        return $user;
    }

    /** @return array{string, ElementInterface} */
    private static function room(Request $request): array
    {
        [$room, $kind, $id, $siteId] = RoomRequest::room($request);
        $element = Rooms::elementOf($kind, $id, $siteId);
        abort_unless($element !== null && Rooms::mayView(RoomRequest::user(), $element), 404);

        return [$room, $element];
    }
}
