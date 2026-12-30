<?php
// Resets a draft (DRAFT_ID env, default: the e2e draft) to the seed content: title, richBody,
// and the simple fields. Never run it on a draft that people use.
// LIVE=1: resets the live e2e entry instead, deletes all provisional drafts of it, and clears its room's revoked list.
require_once __DIR__.'/e2e-target.php';
if (getenv('LIVE')) {
    $draft = CraftCms\Cms\Entry\Elements\Entry::find()->id(e2eEntryId())->status(null)->one();
    foreach (CraftCms\Cms\Entry\Elements\Entry::find()->draftOf($draft)->provisionalDrafts(true)->draftCreator(null)->status(null)->all() as $provisional) {
        CraftCms\Cms\Support\Facades\Elements::deleteElement($provisional, true);
    }
    // The room's revoked list: a member whom the moderate suite removed can join again.
    Anvildev\Multiplayer\Multiplayer::cache()->forget('multiplayer:revoked:'.Anvildev\Multiplayer\Rooms\Rooms::name(Anvildev\Multiplayer\Rooms\Rooms::ENTRY, $draft->id, $draft->siteId));
} else {
    $draft = CraftCms\Cms\Entry\Elements\Entry::find()->draftId((int) (getenv('DRAFT_ID') ?: e2eDraftId()))->status(null)->one();
}
$draft->title = 'Multiplayer e2e';
$draft->slug = 'multiplayer-e2e';
$draft->setFieldValue('richBody', e2eSeedBody());
foreach (e2eResetValues() as $handle => $value) {
    $draft->setFieldValue($handle, $value);
}
$draft->setFieldValue('hero', ['fields' => ['heroHeading' => null, 'heroDark' => false]]);
$ok = CraftCms\Cms\Support\Facades\Elements::saveElement($draft);
// Two nested entries in each Matrix field, fresh each time.
$type = CraftCms\Cms\Support\Facades\EntryTypes::getEntryTypeByHandle('textBlock');
foreach (['blocks', 'cards'] as $handle) {
    $field = CraftCms\Cms\Support\Facades\Fields::getFieldByHandle($handle);
    foreach (CraftCms\Cms\Entry\Elements\Entry::find()->fieldId($field->id)->ownerId($draft->id)->status(null)->all() as $old) {
        CraftCms\Cms\Support\Facades\Elements::deleteElement($old, true);
    }
    foreach (['First block', 'Second block'] as $i => $text) {
        $block = new CraftCms\Cms\Entry\Elements\Entry;
        $block->fieldId = $field->id;
        $block->setOwnerId($draft->id);
        $block->setPrimaryOwnerId($draft->id);
        $block->typeId = $type->id;
        $block->siteId = $draft->siteId;
        $block->sortOrder = $i + 1;
        $block->setFieldValue('blockText', $text);
        $ok = CraftCms\Cms\Support\Facades\Elements::saveElement($block) && $ok;
    }
}
// The reset gives the draft new blocks that have no link to the entry's blocks. If the draft were
// outdated, Craft's edit page would merge the entry's blocks into it on load (4 blocks, not 2). A real
// draft shares its blocks with the entry and merges correctly. So mark the test draft as merged.
if ($draft->getIsDraft()) {
    Illuminate\Support\Facades\DB::table('elements')->where('id', $draft->id)->update(['dateLastMerged' => now()->addSecond()]);
}
e2eOut($ok ? 'reset' : ['failed' => $draft->errors()->toArray()]);
