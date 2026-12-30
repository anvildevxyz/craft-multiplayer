<?php

// Prints the nested entries of the richBody field as JSON, for tests/e2e/cke-entries.mjs:
// for the e2e entry ("canonical"), its shared draft ("draft") and each provisional draft ("provisional:<user>"):
//   id    the element ID
//   html  the nested entry IDs in its stored richBody HTML (<craft-entry> tags), in order
//   owns  the richBody nested entries that it owns (elements_owners), not in the trash
//   primary  the richBody nested entries that it is the primary owner of (not in the trash)
// "texts" has the Block text of each of these nested entries.
use CraftCms\Ckeditor\Data\Entry as EntryChunk;
use CraftCms\Cms\Entry\Elements\Entry;
use CraftCms\Cms\Support\Facades\Fields;
use CraftCms\Cms\User\Elements\User;
use Illuminate\Support\Facades\DB;

require_once __DIR__.'/e2e-target.php';

$field = Fields::getFieldByHandle('richBody');
$canonical = Entry::find()->id(e2eEntryId())->siteId(e2eSiteId())->status(null)->one();
$elements = ['canonical' => $canonical];
$drafts = [
    ...Entry::find()->draftOf($canonical)->provisionalDrafts(true)->draftCreator(null)->siteId(e2eSiteId())->status(null)->all(),
    Entry::find()->draftId(e2eDraftId())->siteId(e2eSiteId())->status(null)->one(),
];
foreach (array_filter($drafts) as $draft) {
    $creator = User::find()->id($draft->draftCreatorId)->one()?->username ?? '?';
    $elements[$draft->isProvisionalDraft ? "provisional:$creator" : 'draft'] = $draft;
}

$out = [];
$seen = [];
foreach ($elements as $name => $element) {
    $value = $element->getFieldValue('richBody');
    $html = $value ? $value->getChunks(false)->filter(fn ($c) => $c instanceof EntryChunk)->map(fn ($c) => $c->entryId)->values()->all() : [];
    $owns = DB::table('elements_owners as eo')->join('entries as e', 'e.id', '=', 'eo.elementId')
        ->join('elements as el', 'el.id', '=', 'e.id')->whereNull('el.dateDeleted')
        ->where('eo.ownerId', $element->id)->where('e.fieldId', $field->id)
        ->pluck('eo.elementId')->map(fn ($id) => (int) $id)->all();
    $out[$name] = ['id' => $element->id, 'html' => $html, 'owns' => $owns];
    array_push($seen, ...$html, ...$owns);
}

$texts = [];
foreach (array_unique($seen) as $id) {
    $texts[$id] = Entry::find()->id($id)->siteId(e2eSiteId())->status(null)->drafts(null)->one()?->getFieldValue('blockText');
}
$out['texts'] = $texts;
foreach ($elements as $name => $element) {
    $out[$name]['primary'] = DB::table('entries as e')->join('elements as el', 'el.id', '=', 'e.id')
        ->where('e.fieldId', $field->id)->where('e.primaryOwnerId', $element->id)->whereNull('el.dateDeleted')
        ->pluck('e.id')->map(fn ($id) => (int) $id)->sort()->values()->all();
}

e2eOut($out);
