<?php
// Sets the control panel language of a user: USERNAME_ (default: e2e-viewer), LANG_ (empty: the default).
$user = CraftCms\Cms\User\Elements\User::find()->username(getenv('USERNAME_') ?: 'e2e-viewer')->one();
CraftCms\Cms\Support\Facades\Users::saveUserPreferences($user, ['language' => getenv('LANG_') ?: null]);
echo 'language of ', $user->username, ': ', json_encode(getenv('LANG_') ?: null), PHP_EOL;
