<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Tests\TestCase;
use Illuminate\Support\Facades\DB;

// The database of the suite: MULTIPLAYER_TEST_DATABASE, else DB_DATABASE of phpunit.xml; never a database
// whose name does not end in _test.

it('uses MULTIPLAYER_TEST_DATABASE when it is set', function () {
    expect(TestCase::databaseName('multiplayer_wt_test', 'multiplayer_test'))->toBe('multiplayer_wt_test');
});

it('uses the database of phpunit.xml without the variable', function () {
    expect(TestCase::databaseName(null, 'multiplayer_test'))->toBe('multiplayer_test');
});

it('refuses a database that does not end in _test', function (?string $override, string $configured) {
    TestCase::databaseName($override, $configured);
})->throws(RuntimeException::class, 'does not end in _test')->with([
    'from the variable' => ['db', 'multiplayer_test'],
    'from phpunit.xml' => [null, 'db'],
]);

it('connects to the selected database', function () {
    expect(DB::connection()->getDatabaseName())->toBe(getenv('MULTIPLAYER_TEST_DATABASE') ?: getenv('DB_DATABASE'));
});
