<?php
// Sets the plugin setting clientEventRate (RATE env: a number, or empty for none) through Craft's API.
// The octane-settings suite runs it (tests/run.sh octane-settings).
use CraftCms\Cms\Plugin\Plugins;
$plugins = app(Plugins::class);
$plugin = $plugins->getPlugin('multiplayer');
$rate = getenv('RATE');
require_once __DIR__.'/e2e-target.php';
e2eOut($plugins->savePluginSettings($plugin, ['clientEventRate' => $rate === '' ? null : (int) $rate]) ? 'saved' : 'failed');
