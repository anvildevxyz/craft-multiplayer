<?php
// Sets the plugin setting maxEditors through Craft's API: MAX env, a number, or empty for no limit.
// The full suite runs it (tests/run.sh full).
use CraftCms\Cms\Plugin\Plugins;

require_once __DIR__.'/e2e-target.php';
$plugins = app(Plugins::class);
$max = getenv('MAX');
e2eOut($plugins->savePluginSettings($plugins->getPlugin('multiplayer'), ['maxEditors' => $max === '' || $max === false ? null : (int) $max]) ? 'saved' : 'failed');
