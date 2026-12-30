<?php
// Gives the test user "e2e-editor" an editor's rights on News (entries and drafts of others included):
// the same rights as the editor of the Pest tests (tests/Content.php). CO_EDIT=1 adds the plugin's
// co-edit permission.
require_once __DIR__.'/../Content.php';
$section = CraftCms\Cms\Support\Facades\Sections::getSectionByHandle('news');
$editor = CraftCms\Cms\User\Elements\User::find()->username('e2e-editor')->one();
$permissions = Anvildev\Multiplayer\Tests\Content::editorPermissions($section->uid, (bool) getenv('CO_EDIT'));
echo CraftCms\Cms\Support\Facades\UserPermissions::saveUserPermissions($editor->id, $permissions) ? 'editor: '.count($permissions)." permissions\n" : "failed\n";
