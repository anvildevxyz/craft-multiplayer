<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Tests;

use Anvildev\Multiplayer\Comments\CommentAnchors;
use CraftCms\Cms\Plugin\Testing\PluginTestCase;
use Illuminate\Filesystem\Filesystem;
use Illuminate\Support\Facades\Storage;
use Override;
use RuntimeException;

/**
 * Base case for the plugin's Pest tests: a fresh Craft install with the plugin installed, from Craft's own
 * PluginTestCase. Run in a PHP 8.5 environment with MySQL, for example the DDEV web container:
 *
 *   docker exec -u $(id -u) -w /var/www/html/plugins/craft-multiplayer ddev-<project>-web vendor/bin/pest
 *
 * The plugin is not listed as a provider: PluginTestCase installs it through Craft's own plugin loading.
 *
 * MULTIPLAYER_TEST_DATABASE selects another database than phpunit.xml's multiplayer_test, for example for a
 * second checkout that runs its tests at the same time:
 *
 *   docker exec -e MULTIPLAYER_TEST_DATABASE=multiplayer_wt_test ... vendor/bin/pest
 */
abstract class TestCase extends PluginTestCase
{
    #[Override]
    protected function setUp(): void
    {
        parent::setUp();

        // The asset of Content::make() goes to a fake `public` disk, and the files go after the test.
        $public = Storage::fake('public');
        $this->beforeApplicationDestroyed(fn () => (new Filesystem)->deleteDirectory($public->path('')));
    }

    /**
     * The plugin's install (in each test, in the test's database transaction) makes its tables when they
     * are not there. MySQL commits a transaction at a CREATE TABLE, and the test's changes would stay:
     * the tables come here, before the first transaction.
     */
    #[Override]
    protected function migrateDatabases(): void
    {
        parent::migrateDatabases();
        CommentAnchors::createTable();
    }

    #[Override]
    protected function defineEnvironment($app): void
    {
        parent::defineEnvironment($app);

        $connection = $app['config']->get('database.default');
        $key = "database.connections.$connection.database";
        $app['config']->set($key, self::databaseName(
            getenv('MULTIPLAYER_TEST_DATABASE') ?: null,
            (string) $app['config']->get($key),
        ));

        $app['config']->set('app.key', 'base64:'.base64_encode(random_bytes(32)));
    }

    /**
     * The database that the suite installs Craft in: $override (MULTIPLAYER_TEST_DATABASE) if it is set, else
     * $configured (DB_DATABASE of phpunit.xml). migrate:fresh drops every table, so this refuses any database
     * that is not clearly a test database.
     */
    public static function databaseName(?string $override, string $configured): string
    {
        $database = $override ?? $configured;
        if (! str_ends_with($database, '_test')) {
            throw new RuntimeException("The tests drop every table in the database. \"$database\" does not end in _test: set MULTIPLAYER_TEST_DATABASE, or DB_DATABASE in phpunit.xml.");
        }

        return $database;
    }
}
