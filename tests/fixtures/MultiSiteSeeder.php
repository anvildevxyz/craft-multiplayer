<?php

declare(strict_types=1);

namespace Anvildev\MultiplayerTests\Fixtures;

use CraftCms\Cms\Section\Data\SectionSiteSettings;
use CraftCms\Cms\Site\Data\Site;
use CraftCms\Cms\Support\Facades\Fields;
use CraftCms\Cms\Support\Facades\Sections;
use CraftCms\Cms\Support\Facades\Sites;
use Illuminate\Database\Seeder;
use RuntimeException;

/**
 * Adds a second site ("German", handle `de`) for the multi-site tests of the Multiplayer plugin:
 *
 *   tests/run.sh setup multisite   (from the plugin folder)
 *
 * The News section gets the new site too, and the `subtitle` field becomes translatable per site, so
 * that the tests have one field of each kind: per site (title, subtitle) and shared by all sites (the
 * other fields, Craft's default).
 */
class MultiSiteSeeder extends Seeder
{
    public function run(): void
    {
        $primary = Sites::getPrimarySite();

        $site = Sites::getSiteByHandle('de', true);
        if (! $site) {
            $site = new Site([
                'groupId' => $primary->groupId,
                'name' => 'German',
                'handle' => 'de',
                'language' => 'de-CH',
                'hasUrls' => false,
                'baseUrl' => null,
                'enabled' => true,
            ]);
            Sites::saveSite($site) || self::fail('Site', $site);
        }

        $section = Sections::getSectionByHandle('news') ?? throw new RuntimeException('Run MultiplayerDemoSeeder first.');
        $settings = $section->getSiteSettings();
        if (! isset($settings[$site->id])) {
            $settings[$site->id] = new SectionSiteSettings(['siteId' => $site->id, 'hasUrls' => false]);
            $section->setSiteSettings($settings);
            Sections::saveSection($section) || self::fail('Section', $section);
        }

        $subtitle = Fields::getFieldByHandle('subtitle');
        if ($subtitle && $subtitle->translationMethod !== 'site') {
            $subtitle->translationMethod = 'site';
            Fields::saveField($subtitle) || self::fail('Field', $subtitle);
        }

        $this->command->info("Site {$site->handle}: id {$site->id}, uid {$site->uid}");
    }

    /** Stops the seeder with the validation errors of a model that did not save. */
    private static function fail(string $what, object $model): never
    {
        throw new RuntimeException("$what: ".json_encode($model->errors()->toArray()));
    }
}
