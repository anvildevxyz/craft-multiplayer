<?php
// Makes the test users of the end-to-end suites, all with the password in E2E_PASSWORD:
//   e2e-a, e2e-b   admins
//   e2e-viewer     may only view News entries (and other users' drafts)
//   e2e-editor     an editor of News, not an admin, with the co-edit permission
// Safe to run again: existing users keep their ID and get the password again.
require_once __DIR__.'/e2e-target.php';
foreach (['e2e-a' => true, 'e2e-b' => true, 'e2e-viewer' => false, 'e2e-editor' => false] as $username => $admin) {
    echo $username, ': ', e2eUser($username, $admin)->id, "\n";
}

putenv('VIEWER=e2e-viewer');
require __DIR__.'/viewer-permissions.php';
putenv('CO_EDIT=1');
require __DIR__.'/editor-permissions.php';
