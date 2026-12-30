<?php
// Prints what tests/run.sh needs: the IDs of the e2e entry, its shared draft, the entry "Multiplayer
// test" (the related entry of the Entries field checks) and an asset of the volume "uploads", and the
// site URL (the suites' CRAFT_URL when it is not set).
require_once __DIR__.'/e2e-target.php';
e2eOut([
    'url' => rtrim((string) config('app.url'), '/'),
    'entry' => e2eEntryId(),
    'draft' => e2eDraftId(),
    'related' => CraftCms\Cms\Entry\Elements\Entry::find()->section('news')->title('Multiplayer test')->status(null)->one()?->id,
    'asset' => CraftCms\Cms\Asset\Elements\Asset::find()->volume('uploads')->one()?->id,
]);
