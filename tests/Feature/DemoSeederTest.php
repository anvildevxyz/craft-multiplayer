<?php

declare(strict_types=1);

use Anvildev\MultiplayerTests\Fixtures\MultiplayerDemoSeeder;
use CraftCms\Cms\Entry\Elements\Entry;
use CraftCms\Cms\Support\Facades\Elements;
use CraftCms\Cms\Support\Facades\Fields;
use CraftCms\Cms\User\Elements\User;

// The e2e seeder (tests/fixtures/MultiplayerDemoSeeder.php, `tests/run.sh setup`) on a fresh install,
// whose only admin is not named "admin".

beforeEach(function () {
    if (! class_exists(CraftCms\Ckeditor\Field::class)) {
        $this->markTestSkipped('The seeder needs craftcms/ckeditor.');
    }
    // The test install has only this plugin: register the CKEditor field's listeners as its plugin does.
    CraftCms\Ckeditor\Field::registerListeners();
    require_once dirname(__DIR__).'/fixtures/MultiplayerDemoSeeder.php';
});

/** Runs the seeder and returns the files that it left in the temp folder. */
function seed(object $test): array
{
    $before = glob(sys_get_temp_dir().'/mp*') ?: [];
    // Each `tests/run.sh setup` is a new process: forget the fields that this one read.
    Fields::refreshFields();
    $test->artisan('db:seed', ['--class' => MultiplayerDemoSeeder::class, '--force' => true])->assertSuccessful();

    return array_values(array_diff(glob(sys_get_temp_dir().'/mp*') ?: [], $before));
}

/** Runs a fixture of tests/fixtures and returns its result (the line that starts with "@e2e "). */
function fixtureResult(string $name): mixed
{
    ob_start();
    require dirname(__DIR__)."/fixtures/$name.php";
    preg_match('/^@e2e (.*)$/m', (string) ob_get_clean(), $match);

    return json_decode($match[1] ?? 'null', true);
}

/** @return list<string> the slugs of the News entries (no drafts) */
function newsSlugs(): array
{
    return Entry::find()->section('news')->status(null)->orderBy('elements.id')->collect()->map(fn (Entry $e) => $e->slug)->all();
}

// One test for both runs: Craft keeps some of the seeded config in memory, which a second test would
// read after the rollback of the first.
it('uses the first admin when no user is named admin, leaves no temp file, makes no second entry after a title change, and resets the e2e draft', function () {
    $admin = User::find()->admin()->status(null)->one();
    expect($admin->username)->not->toBe('admin');

    expect(seed($this))->toBe([])
        ->and(newsSlugs())->toBe(['multiplayer-test', 'multiplayer-e2e'])
        ->and(Entry::find()->section('news')->slug('multiplayer-e2e')->status(null)->one()->authorId)->toBe($admin->id)
        ->and(e2eDraftId())->toBeInt();

    $entry = Entry::find()->section('news')->slug('multiplayer-e2e')->status(null)->one();
    $entry->title = 'Renamed';
    Elements::saveElement($entry) || throw new RuntimeException('entry');

    expect(seed($this))->toBe([])
        ->and(newsSlugs())->toBe(['multiplayer-test', 'multiplayer-e2e']);

    // The fixtures read the field list and the seed body from e2e-target.php.
    expect(fixtureResult('draft-reset'))->toBe('reset');
    $fields = fixtureResult('draft-fields');

    expect(array_keys($fields))->toBe(['title', 'slug', ...array_keys(e2eResetValues()), 'hero', 'blocks', 'cards'])
        ->and($fields['subtitle'])->toBeNull()
        ->and($fields['featured'])->toBeFalse()
        ->and($fields['channels'])->toBe([])
        ->and($fields['blocks'])->toBe(['First block', 'Second block'])
        ->and((string) Entry::find()->draftId(e2eDraftId())->status(null)->one()->getFieldValue('richBody'))->toContain('First paragraph of the test entry.');
});


it('throws a clear message when there is no admin', function () {
    User::find()->admin()->status(null)->collect()->each(fn (User $u) => Elements::deleteElement($u, true));

    expect(fn () => e2eAdmin())->toThrow(RuntimeException::class, 'No admin user');
});
