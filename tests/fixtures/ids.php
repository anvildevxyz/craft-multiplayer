<?php
// Prints the IDs of the test assets and users as JSON, for tests/e2e/all-fields.mjs.
require_once __DIR__.'/e2e-target.php';
$assets = CraftCms\Cms\Asset\Elements\Asset::find()->volume('uploads')->orderBy('filename')->all();
// Two users for the Users field: the test users e2e-a and e2e-viewer (tests/run.sh setup).
$users = CraftCms\Cms\User\Elements\User::find()->username(['e2e-a', 'e2e-viewer'])->orderBy('username')->limit(2)->all();
e2eOut([
    'assets' => array_map(fn ($a) => ['id' => $a->id, 'label' => $a->title, 'filename' => $a->filename], $assets),
    'users' => array_map(fn ($u) => ['id' => $u->id, 'label' => $u->username], $users),
]);
