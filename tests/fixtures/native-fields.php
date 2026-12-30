<?php
// Prints the stored native fields of the e2e entry as JSON: slug, postDate ("Y-m-d H:i", as the edit
// form shows it) and postDateIso (with the time zone, to set the same time again), authorIds, and the
// summary. Default: the live entry. LIVE=<username>: that user's
// provisional draft of it (the entry itself when there is none; `provisional` tells which).
require_once __DIR__.'/e2e-target.php';
$entry = getenv('LIVE')
    ? e2eTarget()
    : CraftCms\Cms\Entry\Elements\Entry::find()->id(e2eEntryId())->siteId(e2eSiteId())->status(null)->one();
e2eOut([
    'provisional' => (bool) $entry->isProvisionalDraft,
    'slug' => $entry->slug,
    'postDate' => $entry->postDate?->format('Y-m-d H:i'),
    'postDateIso' => $entry->postDate?->format(DATE_ATOM),
    'authorIds' => array_map('intval', $entry->getAuthorIds()),
    'summary' => $entry->getFieldValue('summary'),
]);
