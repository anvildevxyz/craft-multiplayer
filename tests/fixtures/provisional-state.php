<?php
// Prints the provisional drafts of the e2e entry as JSON: creator, title,
// subtitle, the number of blocks, and if the body has MARK (default "unsaved").
use CraftCms\Cms\Entry\Elements\Entry;

require_once __DIR__.'/e2e-target.php';
$id = e2eEntryId();
$mark = getenv('MARK') ?: 'unsaved';
$out = [];
foreach (Entry::find()->draftOf($id)->provisionalDrafts()->siteId(e2eSiteId())->status(null)->all() as $draft) {
    $out[] = [
        'creator' => $draft->draftCreatorId,
        'title' => $draft->title,
        'subtitle' => $draft->getFieldValue('subtitle'),
        'blocks' => $draft->getFieldValue('blocks')->status(null)->count(),
        'bodyHasMark' => str_contains((string) $draft->getFieldValue('richBody'), $mark),
    ];
}
e2eOut($out);
