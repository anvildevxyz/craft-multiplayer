<?php
// Makes a fresh shared draft of the live e2e entry (for the apply test) and prints its draft ID as JSON.
// First it deletes the "Apply test" drafts of the entry that an earlier, failed run left.
// CLEAN=1: only deletes them.
require_once __DIR__.'/e2e-target.php';
$entry = CraftCms\Cms\Entry\Elements\Entry::find()->id(e2eEntryId())->siteId(e2eSiteId())->status(null)->one();
$deleted = 0;
foreach (CraftCms\Cms\Entry\Elements\Entry::find()->draftOf($entry)->provisionalDrafts(false)->status(null)->all() as $old) {
    if (str_starts_with((string) $old->draftName, 'Apply test')) {
        CraftCms\Cms\Support\Facades\Elements::deleteElement($old, true);
        $deleted++;
    }
}
if (getenv('CLEAN')) {
    e2eOut(['deleted' => $deleted]);

    return;
}
$creator = CraftCms\Cms\User\Elements\User::find()->username('e2e-a')->one() ?? e2eAdmin();
$draft = app(CraftCms\Cms\Element\Drafts::class)->createDraft($entry, $creator->id, 'Apply test');
e2eOut(['draftId' => $draft->draftId, 'elementId' => $draft->id]);
