<?php
// Prints the live e2e entry as JSON: some fields, its cards and blocks (ID and text), and its provisional drafts.
require_once __DIR__.'/e2e-target.php';
$entry = CraftCms\Cms\Entry\Elements\Entry::find()->id(e2eEntryId())->siteId(e2eSiteId())->status(null)->one();
$nested = fn ($handle) => array_map(fn ($e) => ['id' => $e->id, 'text' => $e->getFieldValue('blockText')], $entry->getFieldValue($handle)->status(null)->all());
$drafts = Illuminate\Support\Facades\DB::table('elements as e')->join('drafts as d', 'd.id', '=', 'e.draftId')
    ->where('e.canonicalId', $entry->id)->whereNull('e.dateDeleted')->where('d.provisional', true)->pluck('d.creatorId', 'e.id');
e2eOut([
    'title' => $entry->title,
    'subtitle' => $entry->getFieldValue('subtitle'),
    'summary' => $entry->getFieldValue('summary'),
    'richBody' => (fn ($v) => $v instanceof Stringable || is_string($v) ? (string) $v : null)($entry->getFieldValue('richBody')),
    'cards' => $nested('cards'),
    'blocks' => $nested('blocks'),
    'provisionalDrafts' => $drafts,
]);
