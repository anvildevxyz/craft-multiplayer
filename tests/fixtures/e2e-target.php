<?php
// Shared parts of the fixtures. The suites read a fixture's result from its one output line that starts
// with "@e2e " (e2eOut()): PHP warnings or deprecation notices around it do not matter.
//
// The e2e entry is the News entry with the slug "multiplayer-e2e", and its draft is the shared draft
// "E2E session" (tests/fixtures/MultiplayerDemoSeeder.php). E2E_ENTRY and E2E_DRAFT override them.
if (! function_exists('e2eTarget')) {
    /** Prints a fixture's result as the line that the suites read. */
    function e2eOut(mixed $data): void
    {
        echo PHP_EOL, '@e2e ', json_encode($data), PHP_EOL;
    }

    /**
     * Makes or updates a test user with the password in E2E_PASSWORD, and activates it. Safe to run
     * again: an existing user keeps its ID.
     */
    function e2eUser(string $username, bool $admin = false): CraftCms\Cms\User\Elements\User
    {
        $user = CraftCms\Cms\User\Elements\User::find()->username($username)->status(null)->one() ?? new CraftCms\Cms\User\Elements\User;
        $user->username = $username;
        $user->email ??= "$username@example.com";
        $user->admin = $admin;
        $user->newPassword = getenv('E2E_PASSWORD') ?: throw new RuntimeException('Set E2E_PASSWORD.');
        CraftCms\Cms\Support\Facades\Elements::saveElement($user) || throw new RuntimeException("$username: ".json_encode($user->errors()->toArray()));
        if (! $user->active) {
            CraftCms\Cms\Support\Facades\Users::activateUser($user);
        }

        return $user;
    }

    /** The richBody of the seeded entries, and of a reset draft. */
    function e2eSeedBody(): string
    {
        return '<h2>Shared draft</h2><p>First paragraph of the test entry.</p><p>Second paragraph. Two people edit this at the same time.</p>';
    }

    /**
     * The simple fields of the e2e entry (not richBody, the Matrix fields and `hero`), with the value that
     * draft-reset.php gives them. draft-fields.php prints the same fields.
     *
     * @return array<string, mixed>
     */
    function e2eResetValues(): array
    {
        return [
            'subtitle' => null, 'summary' => null, 'rating' => null, 'category' => null, 'channels' => [],
            'featured' => false, 'eventDate' => null, 'accent' => null, 'related' => [],
            'email' => null, 'website' => null, 'price' => null, 'loudness' => null, 'startTime' => null,
            'size' => null, 'topics' => [], 'alignment' => null, 'country' => null, 'badgeIcon' => null,
            'meta' => null, 'notesMd' => null, 'specs' => [], 'people' => [], 'images' => [],
        ];
    }

    /** The user "admin", else the admin with the lowest ID. The seeder and make-draft.php use it. */
    function e2eAdmin(): CraftCms\Cms\User\Elements\User
    {
        return CraftCms\Cms\User\Elements\User::find()->username('admin')->admin()->status(null)->one()
            ?? CraftCms\Cms\User\Elements\User::find()->admin()->status(null)->orderBy('elements.id')->one()
            ?? throw new RuntimeException('No admin user: make one first (php artisan craft:users/create --admin).');
    }

    /** The primary site: the e2e entry's site. Not always 1. */
    function e2eSiteId(): int
    {
        return (int) CraftCms\Cms\Support\Facades\Sites::getPrimarySite()->id;
    }

    function e2eEntryId(): int
    {
        if ($id = (int) getenv('E2E_ENTRY')) {
            return $id;
        }
        $entry = CraftCms\Cms\Entry\Elements\Entry::find()->section('news')->slug('multiplayer-e2e')
            ->siteId(e2eSiteId())->status(null)->one();

        return (int) ($entry?->id ?? throw new RuntimeException('No e2e entry: run tests/run.sh setup.'));
    }

    function e2eDraftId(): int
    {
        if ($id = (int) getenv('E2E_DRAFT')) {
            return $id;
        }
        foreach (CraftCms\Cms\Entry\Elements\Entry::find()->draftOf(e2eEntryId())->status(null)->all() as $draft) {
            if (! $draft->isProvisionalDraft && $draft->draftName === 'E2E session') {
                return (int) $draft->draftId;
            }
        }

        throw new RuntimeException('No e2e draft: run tests/run.sh setup.');
    }

    /**
     * The element that the e2e checks read: the draft DRAFT_ID (default: the e2e draft), or, with the env
     * LIVE=<username>, that user's provisional draft of the live entry (the entry itself when there is none).
     */
    function e2eTarget(): CraftCms\Cms\Entry\Elements\Entry
    {
        $live = getenv('LIVE');
        if ($live && ! is_numeric($live)) {
            $user = CraftCms\Cms\User\Elements\User::find()->username($live)->one();
            $provisional = CraftCms\Cms\Entry\Elements\Entry::find()->draftOf(e2eEntryId())->provisionalDrafts(true)->draftCreator($user)->status(null)->siteId(e2eSiteId())->one();

            return $provisional ?? CraftCms\Cms\Entry\Elements\Entry::find()->id(e2eEntryId())->status(null)->siteId(e2eSiteId())->one();
        }

        return CraftCms\Cms\Entry\Elements\Entry::find()->draftId((int) (getenv('DRAFT_ID') ?: e2eDraftId()))->status(null)->one();
    }
}
