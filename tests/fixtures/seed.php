<?php
// Makes the test content: tests/run.sh setup. SEEDER=MultiSiteSeeder adds the second site instead.
// Safe to run again: the seeders reuse what exists.
require_once __DIR__.'/MultiplayerDemoSeeder.php';
require_once __DIR__.'/MultiSiteSeeder.php';

$class = 'Anvildev\\MultiplayerTests\\Fixtures\\'.(getenv('SEEDER') ?: 'MultiplayerDemoSeeder');
Illuminate\Support\Facades\Artisan::call('db:seed', ['--class' => $class, '--force' => true]);
echo Illuminate\Support\Facades\Artisan::output();
