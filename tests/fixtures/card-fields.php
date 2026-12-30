<?php
// Prints the stored fields of a card as JSON. Run with the env CARD_ID.
require_once __DIR__.'/e2e-target.php';
$id = (int) getenv('CARD_ID');
// LIVE (any value): in a live entry, a saved change to a card goes into a changed copy of it, for the
// users' provisional drafts. Read the newest copy when there is one.
if (getenv('LIVE')) {
    $copy = \Illuminate\Support\Facades\DB::table('elements')->where('canonicalId', $id)->whereNull('draftId')->whereNull('revisionId')->whereNull('dateDeleted')->orderByDesc('dateUpdated')->value('id');
    $id = $copy ? (int) $copy : $id;
}
$card = \CraftCms\Cms\Entry\Elements\Entry::find()->id($id)->status(null)->siteId(e2eSiteId())->one();
$rich = $card?->getFieldValue('blockRich');
e2eOut($card ? ['title' => $card->title, 'blockText' => $card->getFieldValue('blockText'), 'blockFlag' => (bool) $card->getFieldValue('blockFlag'), 'blockRich' => $rich === null ? null : (string) $rich] : null);
