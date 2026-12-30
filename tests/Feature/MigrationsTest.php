<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Multiplayer;

// Craft runs a plugin's new migrations on an update (`craft up`, the Updates screen) only when the plugin's
// schemaVersion is higher than the stored one. A migration without a new schema version never runs on an
// update.

it('has a higher schema version for each migration, so that an update runs it', function () {
    // Each dated migration, with the schema version that came with it. Add a new migration here.
    $versions = [];
    $files = array_map(fn (string $file) => basename($file, '.php'), glob(Multiplayer::getInstance()->getMigrationsPath().'/2*.php'));

    expect($files)->toBe(array_keys($versions));
    // The schema version of the first release: Install.php makes everything for it.
    $previous = '1.0.0';
    foreach ($versions as $version) {
        expect(version_compare($version, $previous, '>'))->toBeTrue();
        $previous = $version;
    }
    expect(Multiplayer::getInstance()->schemaVersion)->toBe($previous);
});
