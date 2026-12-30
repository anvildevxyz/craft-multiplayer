<?php
// The watch role for the watch suite: ON=1 turns the setting `watchRole` on and gives the viewer
// (VIEWER env, default e2e-viewer) its view permissions and "Watch live sessions"; ON=0 turns the
// setting off and gives the viewer its view permissions only (viewer-permissions.php).
use Anvildev\Multiplayer\Multiplayer;
use CraftCms\Cms\Plugin\Plugins;
use CraftCms\Cms\Support\Facades\Sections;
use CraftCms\Cms\Support\Facades\UserPermissions;
use CraftCms\Cms\User\Elements\User;

require_once __DIR__.'/e2e-target.php';
$on = getenv('ON') === '1';
$plugins = app(Plugins::class);
$saved = $plugins->savePluginSettings($plugins->getPlugin('multiplayer'), ['watchRole' => $on]);
$section = Sections::getSectionByHandle('news');
$viewer = User::find()->username(getenv('VIEWER') ?: 'e2e-viewer')->one();
$permissions = ['accessCp', "viewEntries:$section->uid", "viewPeerEntries:$section->uid", "viewPeerEntryDrafts:$section->uid"];
$ok = $viewer !== null && UserPermissions::saveUserPermissions($viewer->id, $on ? [...$permissions, Multiplayer::WATCH_PERMISSION] : $permissions);
e2eOut($saved && $ok ? ($on ? 'watch on' : 'watch off') : 'failed');
