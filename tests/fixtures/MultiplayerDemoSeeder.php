<?php

namespace Anvildev\MultiplayerTests\Fixtures;

use CraftCms\Ckeditor\Field as CkeditorField;
use CraftCms\Cms\Asset\Data\Volume;
use CraftCms\Cms\Asset\Elements\Asset;
use CraftCms\Cms\Asset\Validation\AssetRules;
use CraftCms\Cms\Field\Addresses;
use CraftCms\Cms\Field\Assets;
use CraftCms\Cms\Field\ButtonGroup;
use CraftCms\Cms\Field\ContentBlock;
use CraftCms\Cms\Field\Country;
use CraftCms\Cms\Field\Email;
use CraftCms\Cms\Field\Icon;
use CraftCms\Cms\Field\Json;
use CraftCms\Cms\Field\Link;
use CraftCms\Cms\Field\Markdown;
use CraftCms\Cms\Field\Matrix;
use CraftCms\Cms\Field\Money;
use CraftCms\Cms\Field\MultiSelect;
use CraftCms\Cms\Field\RadioButtons;
use CraftCms\Cms\Field\Range;
use CraftCms\Cms\Field\Table;
use CraftCms\Cms\Field\Time;
use CraftCms\Cms\Field\Users;
use CraftCms\Cms\Support\Facades\Folders;
use CraftCms\Cms\Support\Facades\Volumes;
use CraftCms\Cms\Entry\Data\EntryType;
use CraftCms\Cms\Entry\Elements\Entry;
use CraftCms\Cms\Field\Checkboxes;
use CraftCms\Cms\Field\Color;
use CraftCms\Cms\Field\Date;
use CraftCms\Cms\Field\Dropdown;
use CraftCms\Cms\Field\Entries;
use CraftCms\Cms\Field\Lightswitch;
use CraftCms\Cms\Field\Number;
use CraftCms\Cms\Field\PlainText;
use CraftCms\Cms\FieldLayout\FieldLayout;
use CraftCms\Cms\FieldLayout\LayoutElements\CustomField;
use CraftCms\Cms\FieldLayout\LayoutElements\Entries\EntryTitleField;
use CraftCms\Cms\ProjectConfig\ProjectConfig;
use CraftCms\Cms\Section\Data\Section;
use CraftCms\Cms\Section\Data\SectionSiteSettings;
use CraftCms\Cms\Section\Enums\SectionType;
use CraftCms\Cms\Support\Facades\Drafts;
use CraftCms\Cms\Support\Facades\Elements;
use CraftCms\Cms\Support\Facades\EntryTypes;
use CraftCms\Cms\Support\Facades\Fields;
use CraftCms\Cms\Support\Facades\Sections;
use CraftCms\Cms\Support\Facades\Sites;
use Illuminate\Database\Seeder;
use RuntimeException;

require_once __DIR__.'/e2e-target.php';

/**
 * Test content for the Multiplayer plugin: a CKEditor field `richBody`, a News section,
 * an entry "Multiplayer test" with a shared (not provisional) draft "Collab session" to try by hand,
 * and an entry "Multiplayer e2e" with a draft "E2E session" that only the end-to-end test uses.
 * The test users come from users.php.
 *
 *   tests/run.sh setup   (from the plugin folder)
 *
 * Safe to run again: it reuses what exists.
 */
class MultiplayerDemoSeeder extends Seeder
{
    /** The CKEditor toolbar of the test fields: the coedit suite needs tables and block quotes. */
    private const array TOOLBAR = ['heading', '|', 'bold', 'italic', 'link', '|', 'bulletedList', 'numberedList', 'blockQuote', 'insertTable', 'horizontalLine', '|', 'createEntry'];

    public function run(ProjectConfig $projectConfig): void
    {
        $projectConfig->readOnly = false;

        $field = Fields::getFieldByHandle('richBody');
        if (! $field) {
            $field = new CkeditorField(['name' => 'Rich Body', 'handle' => 'richBody', 'toolbar' => self::TOOLBAR]);
            Fields::saveField($field) || self::fail('Field', $field);
        }

        // One field of each simple type, to test live values and presence outside CKEditor.
        $options = fn (array $labels) => array_map(fn ($l) => ['label' => $l, 'value' => strtolower($l), 'default' => false], $labels);
        $simpleFields = [
            new PlainText(['name' => 'Subtitle', 'handle' => 'subtitle']),
            new PlainText(['name' => 'Summary', 'handle' => 'summary', 'multiline' => true]),
            new Number(['name' => 'Rating', 'handle' => 'rating']),
            new Dropdown(['name' => 'Category', 'handle' => 'category', 'options' => $options(['News', 'Opinion', 'Review'])]),
            new Checkboxes(['name' => 'Channels', 'handle' => 'channels', 'options' => $options(['Web', 'Newsletter', 'Social'])]),
            new Lightswitch(['name' => 'Featured', 'handle' => 'featured']),
            new Date(['name' => 'Event date', 'handle' => 'eventDate', 'showTime' => true]),
            new Color(['name' => 'Accent', 'handle' => 'accent', 'allowCustomColors' => true]),
            new Entries(['name' => 'Related', 'handle' => 'related']),
        ];
        $ensure = function (object $new) {
            $existing = Fields::getFieldByHandle($new->handle);
            if (! $existing) {
                Fields::saveField($new) || self::fail("Field {$new->handle}", $new);
                $existing = $new;
            }

            return $existing;
        };
        $fieldUids = [$field->uid];
        foreach ($simpleFields as $new) {
            $fieldUids[] = $ensure($new)->uid;
        }

        // Every other field type of Craft 6, on a second tab "More fields".
        $volume = Volumes::getVolumeByHandle('uploads');
        if (! $volume) {
            $volume = new Volume(['name' => 'Uploads', 'handle' => 'uploads', 'disk' => 'public', 'hasUrls' => true]);
            Volumes::saveVolume($volume) || self::fail('Volume', $volume);
        }
        foreach (['red' => [229, 72, 77], 'blue' => [11, 123, 219]] as $name => [$r, $g, $b]) {
            if (Asset::find()->volumeId($volume->id)->filename("$name.png")->exists()) {
                continue;
            }
            $image = imagecreatetruecolor(64, 64);
            imagefill($image, 0, 0, imagecolorallocate($image, $r, $g, $b));
            $base = tempnam(sys_get_temp_dir(), 'mp');
            $tmp = "$base.png";
            imagepng($image, $tmp);
            $asset = new Asset;
            $asset->tempFilePath = $tmp;
            $asset->newFilename = "$name.png";
            $asset->newFolderId = Folders::getRootFolderByVolumeId($volume->id)->id;
            $asset->volumeId = $volume->id;
            $asset->avoidFilenameConflicts = true;
            $asset->ruleset->useScenario(AssetRules::SCENARIO_CREATE);
            $saved = Elements::saveElement($asset);
            // tempnam() makes the file $base, and the image is $base.png: delete both.
            foreach ([$base, $tmp] as $file) {
                if (is_file($file)) {
                    unlink($file);
                }
            }
            $saved || self::fail('Asset', $asset);
        }

        // Nested entries for Matrix: a block with a text, a switch and a CKEditor field (for slideouts).
        $blockText = $ensure(new PlainText(['name' => 'Block text', 'handle' => 'blockText']));
        $blockFlag = $ensure(new Lightswitch(['name' => 'Block flag', 'handle' => 'blockFlag']));
        $blockRich = $ensure(new CkeditorField(['name' => 'Block rich text', 'handle' => 'blockRich']));
        $blockType = EntryTypes::getEntryTypeByHandle('textBlock') ?? new EntryType(['name' => 'Text block', 'handle' => 'textBlock']);
        $hasRich = $blockType->id && collect($blockType->getFieldLayout()->getCustomFields())->contains(fn ($f) => $f->handle === 'blockRich');
        if (! $blockType->id || ! $hasRich) {
            $blockType->setFieldLayout(FieldLayout::createFromConfig([
                'type' => Entry::class,
                'tabs' => [['name' => 'Content', 'elements' => [
                    ['type' => EntryTitleField::class, 'required' => false],
                    ['type' => CustomField::class, 'fieldUid' => $blockText->uid],
                    ['type' => CustomField::class, 'fieldUid' => $blockFlag->uid],
                    ['type' => CustomField::class, 'fieldUid' => $blockRich->uid],
                ]]],
            ]));
            EntryTypes::saveEntryType($blockType) || self::fail('Block type', $blockType);
        }
        // Nested entries inside CKEditor: the "create entry" button of richBody adds a Text block.
        if (! in_array('createEntry', $field->toolbar, true) || $field->getEntryTypeIds() !== [$blockType->id]) {
            $field->toolbar = [...array_values(array_diff($field->toolbar, ['createEntry'])), '|', 'createEntry'];
            $field->setEntryTypes([$blockType->uid]);
            Fields::saveField($field) || self::fail('Field richBody (nested entries)', $field);
        }
        $heroHeading = $ensure(new PlainText(['name' => 'Hero heading', 'handle' => 'heroHeading']));
        $heroDark = $ensure(new Lightswitch(['name' => 'Hero dark', 'handle' => 'heroDark']));

        $blocks = Fields::getFieldByHandle('blocks');
        if (! $blocks) {
            $blocks = new Matrix(['name' => 'Blocks (inline)', 'handle' => 'blocks', 'viewMode' => Matrix::VIEW_MODE_BLOCKS]);
            $blocks->setEntryTypes([$blockType->uid]);
            Fields::saveField($blocks) || self::fail('Matrix', $blocks);
        }
        $cards = Fields::getFieldByHandle('cards');
        if (! $cards) {
            $cards = new Matrix(['name' => 'Blocks (cards)', 'handle' => 'cards', 'viewMode' => Matrix::VIEW_MODE_CARDS]);
            $cards->setEntryTypes([$blockType->uid]);
            Fields::saveField($cards) || self::fail('Matrix cards', $cards);
        }
        $hero = Fields::getFieldByHandle('hero');
        if (! $hero) {
            $hero = new ContentBlock(['name' => 'Hero', 'handle' => 'hero']);
            $hero->setFieldLayout(FieldLayout::createFromConfig([
                'type' => \CraftCms\Cms\Field\Elements\ContentBlock::class,
                'tabs' => [['name' => 'Content', 'elements' => [
                    ['type' => CustomField::class, 'fieldUid' => $heroHeading->uid],
                    ['type' => CustomField::class, 'fieldUid' => $heroDark->uid],
                ]]],
            ]));
            Fields::saveField($hero) || self::fail('Content block', $hero);
        }

        $moreFields = [
            new Email(['name' => 'Email', 'handle' => 'email']),
            new Link(['name' => 'Website', 'handle' => 'website', 'showLabelField' => true]),
            new Money(['name' => 'Price', 'handle' => 'price', 'currency' => 'CHF']),
            new Range(['name' => 'Volume', 'handle' => 'loudness', 'suffix' => '%']),
            new Time(['name' => 'Start time', 'handle' => 'startTime']),
            new RadioButtons(['name' => 'Size', 'handle' => 'size', 'options' => $options(['Small', 'Medium', 'Large'])]),
            new MultiSelect(['name' => 'Topics', 'handle' => 'topics', 'options' => $options(['Design', 'Code', 'Content'])]),
            new ButtonGroup(['name' => 'Alignment', 'handle' => 'alignment', 'options' => $options(['Left', 'Center', 'Right'])]),
            new Country(['name' => 'Country', 'handle' => 'country']),
            new Icon(['name' => 'Badge icon', 'handle' => 'badgeIcon']),
            new Json(['name' => 'Meta', 'handle' => 'meta']),
            new Markdown(['name' => 'Notes (Markdown)', 'handle' => 'notesMd']),
            new Table(['name' => 'Specs', 'handle' => 'specs', 'columns' => [
                'col1' => ['heading' => 'Name', 'handle' => 'name', 'type' => 'singleline'],
                'col2' => ['heading' => 'Value', 'handle' => 'value', 'type' => 'singleline'],
                'col3' => ['heading' => 'On', 'handle' => 'on', 'type' => 'lightswitch'],
            ], 'defaults' => []]),
            new Users(['name' => 'People', 'handle' => 'people']),
            new Assets(['name' => 'Images', 'handle' => 'images', 'sources' => ["volume:{$volume->uid}"]]),
            new Addresses(['name' => 'Address', 'handle' => 'address']),
        ];
        $moreUids = [];
        foreach ($moreFields as $new) {
            $moreUids[] = $ensure($new)->uid;
        }
        array_push($moreUids, $blocks->uid, $cards->uid, $hero->uid);

        $entryType = EntryTypes::getEntryTypeByHandle('article');
        $layoutUids = $entryType ? collect($entryType->getFieldLayout()->getCustomFields())->map(fn ($f) => $f->uid)->all() : [];
        if (! $entryType || array_diff([...$fieldUids, ...$moreUids], $layoutUids)) {
            $entryType ??= new EntryType(['name' => 'Article', 'handle' => 'article']);
            $entryType->setFieldLayout(FieldLayout::createFromConfig([
                'type' => Entry::class,
                'tabs' => [
                    ['name' => 'Content', 'elements' => [
                        ['type' => EntryTitleField::class],
                        ...array_map(fn ($uid) => ['type' => CustomField::class, 'fieldUid' => $uid], $fieldUids),
                    ]],
                    ['name' => 'More fields', 'elements' => array_map(fn ($uid) => ['type' => CustomField::class, 'fieldUid' => $uid], $moreUids)],
                ],
            ]));
            EntryTypes::saveEntryType($entryType) || self::fail('Entry type', $entryType);
        }

        $section = Sections::getSectionByHandle('news');
        if (! $section) {
            $section = new Section(['name' => 'News', 'handle' => 'news', 'type' => SectionType::Channel]);
            $section->setSiteSettings(Sites::getAllSites(true)->map(fn ($site) => new SectionSiteSettings([
                'siteId' => $site->id,
                'hasUrls' => false,
            ]))->all());
            $section->setEntryTypes([$entryType]);
            Sections::saveSection($section) || self::fail('Section', $section);
        }

        $admin = e2eAdmin();

        // One entry to try co-editing by hand, and one that only the end-to-end test uses. Found by slug,
        // as the fixtures find them (e2eEntryId()): a changed title makes no second entry.
        $entries = [
            'multiplayer-test' => ['Multiplayer test', 'Collab session'],
            'multiplayer-e2e' => ['Multiplayer e2e', 'E2E session'],
        ];
        foreach ($entries as $slug => [$title, $draftName]) {
            $entry = Entry::find()->section('news')->slug($slug)->siteId(e2eSiteId())->status(null)->one();
            if (! $entry) {
                $entry = new Entry;
                $entry->sectionId = $section->id;
                $entry->typeId = $entryType->id;
                $entry->authorId = $admin->id;
                $entry->title = $title;
                $entry->slug = $slug;
                $entry->setFieldValue('richBody', e2eSeedBody());
                Elements::saveElement($entry) || self::fail('Entry', $entry);
            }

            $draft = collect(Entry::find()->draftOf($entry)->status(null)->all())
                ->first(fn (Entry $d) => ! $d->isProvisionalDraft && $d->draftName === $draftName)
                ?? Drafts::createDraft($entry, $admin->id, $draftName);

            $this->command->info("$title: entry {$entry->id}, draftId {$draft->draftId}, site {$draft->siteId}");
            $this->command->info('  Open: '.$draft->getCpEditUrl());
        }
    }

    /** Stops the seeder with the validation errors of a model that did not save. */
    private static function fail(string $what, object $model): never
    {
        throw new RuntimeException("$what: ".json_encode($model->errors()->toArray()));
    }
}
