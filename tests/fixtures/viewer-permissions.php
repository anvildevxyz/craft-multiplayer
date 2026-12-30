<?php
// Gives the test user "viewer" (or VIEWER env) view-only access to the News section, drafts of others included.
$section = CraftCms\Cms\Support\Facades\Sections::getSectionByHandle('news');
$viewer = CraftCms\Cms\User\Elements\User::find()->username(getenv('VIEWER') ?: 'viewer')->one();
$ok = CraftCms\Cms\Support\Facades\UserPermissions::saveUserPermissions($viewer->id, [
    'accessCp',
    "viewEntries:$section->uid",
    "viewPeerEntries:$section->uid",
    "viewPeerEntryDrafts:$section->uid",
]);
echo $ok ? "viewer: view only\n" : "failed\n";
