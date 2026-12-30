<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Http;

use Anvildev\Multiplayer\Comments\CommentAnchors;
use Anvildev\Multiplayer\Multiplayer;
use CraftCms\Cms\Activity\ActivityComments;
use CraftCms\Cms\Element\Contracts\ElementInterface;
use CraftCms\Cms\Http\Requests\ActivityRequest;
use CraftCms\Cms\Site\Data\Site;
use CraftCms\Cms\User\Elements\User;
use Illuminate\Http\JsonResponse;
use Illuminate\Support\Facades\DB;

use function CraftCms\Cms\currentUserElement;
use function CraftCms\Cms\t;

/**
 * Anchored comments. 404 while the setting is off.
 *
 *   store()     creates a Craft comment on the element through Craft's comment service (mentions and
 *               notifications are Craft's own), and its anchor, in one database transaction; 422 with
 *               a message when the element has the most anchors (CommentAnchors::MAX_ANCHORS)
 *   anchors()   the anchors of the element's comments, with `found` for the stored text
 */
class CommentsController
{
    public function store(CommentRequest $request, ActivityComments $comments, CommentAnchors $anchors): JsonResponse
    {
        abort_unless(Multiplayer::settings()->anchoredComments, 404);
        [$subject, $siteId] = self::subject($request);
        $user = currentUserElement();
        abort_unless($user instanceof User, 401);
        if ($anchors->isFull((int) $subject->id, $siteId)) {
            $t = fn (string $message, array $values): string => t($message, $values, category: 'multiplayer');

            return new JsonResponse(['message' => $t('This element has {count} comments on text. It cannot have more. Delete a comment first.', ['count' => (string) CommentAnchors::MAX_ANCHORS])], 422);
        }
        $anchor = [
            'fieldPath' => $request->string('fieldPath')->toString(),
            'quote' => $request->string('quote')->toString(),
            'prefix' => $request->string('prefix')->toString(),
            'suffix' => $request->string('suffix')->toString(),
        ];

        $event = DB::transaction(function () use ($comments, $anchors, $subject, $siteId, $user, $request, $anchor) {
            $event = $comments->create($subject, $user, $siteId === null ? null : Site::get($siteId), $request->string('markdown')->toString());
            $anchors->create($event->id, (int) $subject->id, $siteId, $anchor);

            return $event;
        });

        return new JsonResponse(['anchor' => ['commentId' => $event->id, ...$anchor, 'found' => true, ...$anchors->views(collect([$event]), $user)[$event->id]]]);
    }

    public function anchors(CommentAnchorsRequest $request, CommentAnchors $anchors): JsonResponse
    {
        abort_unless(Multiplayer::settings()->anchoredComments, 404);
        [$subject, $siteId] = self::subject($request);

        $user = currentUserElement();
        abort_unless($user instanceof User, 401);

        return new JsonResponse(['anchors' => $anchors->forElement($subject, $siteId, $user, $request->subjectElement())]);
    }

    /**
     * The comment's subject (the canonical element) and the site of the request's element, as Craft's
     * ActivityCommentsController has them.
     *
     * @return array{ElementInterface, ?int}
     */
    private static function subject(ActivityRequest $request): array
    {
        $siteId = $request->subjectElement()->siteId;

        return [$request->subject(), $siteId === null ? null : (int) $siteId];
    }
}
