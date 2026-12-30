<?php
// Makes the test user "e2e-siteone": an editor of News with the co-edit permission, who may edit only
// the primary site (multi-site test). Also gives e2e-viewer `editSite` for every site, so that it can
// still view entries with more than one site. Password: E2E_PASSWORD.
use CraftCms\Cms\Support\Facades\Sections;
use CraftCms\Cms\Support\Facades\Sites;
use CraftCms\Cms\Support\Facades\UserPermissions;
use CraftCms\Cms\User\Elements\User;

require_once __DIR__.'/e2e-target.php';
$user = e2eUser('e2e-siteone');
$section = Sections::getSectionByHandle('news');
$permissions = ['accessCp', Anvildev\Multiplayer\Multiplayer::PERMISSION, Anvildev\Multiplayer\Multiplayer::sectionPermission($section->uid), 'editSite:'.Sites::getPrimarySite()->uid];
foreach (['viewEntries', 'viewPeerEntries', 'viewPeerEntryDrafts', 'createEntries', 'saveEntries', 'savePeerEntries', 'savePeerEntryDrafts'] as $p) {
    $permissions[] = "$p:$section->uid";
}
UserPermissions::saveUserPermissions($user->id, $permissions);

$viewer = User::find()->username('e2e-viewer')->one();
$viewerPermissions = UserPermissions::getPermissionsByUserId($viewer->id)->all();
foreach (Sites::getAllSites() as $site) {
    $viewerPermissions[] = "editSite:$site->uid";
}
UserPermissions::saveUserPermissions($viewer->id, array_values(array_unique(array_map('strtolower', $viewerPermissions))));
echo "e2e-siteone: {$user->id}\n";
