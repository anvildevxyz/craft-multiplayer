<?php
// Changes the text of a nested entry of the e2e entry from outside its room, as a console command does.
// CARD_ID: the nested entry (a block of the field `blocks`, or a card). TEXT: the new `blockText`.
require_once __DIR__.'/e2e-target.php';
$card = CraftCms\Cms\Entry\Elements\Entry::find()->id((int) getenv('CARD_ID'))->siteId(e2eSiteId())->status(null)->one();
if ($card === null) {
    e2eOut(['failed' => 'no nested entry']);

    return;
}
$card->setFieldValue('blockText', (string) getenv('TEXT'));
$ok = CraftCms\Cms\Support\Facades\Elements::saveElement($card);
e2eOut($ok ? 'saved' : ['failed' => $card->errors()->toArray()]);
