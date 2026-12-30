<?php
// Anchored comments for the comments suite (tests/run.sh comments).
//   SET=1 / SET=0   turns the setting anchoredComments on or off through Craft's API
//   DELETE=<id>     deletes a comment through Craft's comment service, as e2e-a (the suite's
//                   default USER_A)
//   (no SET)        prints the anchors of the live e2e entry, each with its comment's markdown
require_once __DIR__.'/e2e-target.php';
use Anvildev\Multiplayer\Comments\CommentAnchors;
use CraftCms\Cms\Activity\ActivityComments;
use CraftCms\Cms\Activity\Models\ActivityEvent;
use CraftCms\Cms\Plugin\Plugins;
use CraftCms\Cms\User\Elements\User;
use Illuminate\Support\Facades\DB;

$set = getenv('SET');
if ($set !== false && $set !== '') {
    $plugins = app(Plugins::class);
    e2eOut($plugins->savePluginSettings($plugins->getPlugin('multiplayer'), ['anchoredComments' => $set === '1']) ? 'saved' : 'failed');

    return;
}
$delete = getenv('DELETE');
if ($delete !== false && $delete !== '') {
    $user = User::find()->username('e2e-a')->one() ?? throw new RuntimeException('No user e2e-a.');
    app(ActivityComments::class)->delete(ActivityEvent::query()->findOrFail((int) $delete), $user);
    e2eOut('deleted');

    return;
}
e2eOut(DB::table(CommentAnchors::TABLE)->where('elementId', e2eEntryId())->orderBy('id')->get()
    ->map(fn ($row) => ['commentId' => (int) $row->commentId, 'fieldPath' => $row->fieldPath, 'quote' => $row->quote,
        'markdown' => ActivityEvent::query()->find($row->commentId)?->data['markdown'] ?? null])
    ->all());
