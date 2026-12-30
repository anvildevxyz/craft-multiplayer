<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Tests;

use Anvildev\Multiplayer\Multiplayer;
use CraftCms\Cms\Asset\Data\Volume;
use CraftCms\Cms\Asset\Elements\Asset;
use CraftCms\Cms\Asset\Validation\AssetRules;
use CraftCms\Cms\Element\Enums\PropagationMethod;
use CraftCms\Cms\Entry\Data\EntryType;
use CraftCms\Cms\Entry\Elements\Entry;
use CraftCms\Cms\Field\Addresses;
use CraftCms\Cms\Field\Matrix;
use CraftCms\Cms\Field\PlainText;
use CraftCms\Cms\FieldLayout\FieldLayout;
use CraftCms\Cms\FieldLayout\LayoutElements\CustomField;
use CraftCms\Cms\FieldLayout\LayoutElements\Entries\EntryTitleField;
use CraftCms\Cms\Section\Data\Section;
use CraftCms\Cms\Section\Data\SectionSiteSettings;
use CraftCms\Cms\Section\Enums\SectionType;
use CraftCms\Cms\Site\Data\Site;
use CraftCms\Cms\Support\Facades\Drafts;
use CraftCms\Cms\Support\Facades\Elements;
use CraftCms\Cms\Support\Facades\EntryTypes;
use CraftCms\Cms\Support\Facades\Fields;
use CraftCms\Cms\Support\Facades\Folders;
use CraftCms\Cms\Support\Facades\Sections;
use CraftCms\Cms\Support\Facades\Sites;
use CraftCms\Cms\Support\Facades\UserPermissions;
use CraftCms\Cms\Support\Facades\Volumes;
use CraftCms\Cms\User\Elements\User;
use RuntimeException;

/**
 * The content that the room and card-list tests need, made in the test's fresh Craft install:
 *
 * - a News section (entry type "article": a text field `subtitle`, a Matrix field `cards` in cards view,
 *   whose entry type "textBlock" has a text field `blockText`, and an Addresses field `address`);
 * - a live entry with two cards, and a shared (not provisional) draft of it with a card of its own;
 * - an asset in the volume "uploads";
 * - the users: `admin` (Craft's test admin), `admin2` (admin), `viewer` (may only view News entries) and
 *   `editor` (an editor of News, not an admin, with the co-edit permission).
 */
final class Content
{
    public User $admin;

    public User $admin2;

    public User $viewer;

    public User $editor;

    public Section $section;

    public Matrix $cards;

    public Addresses $address;

    /** With make(rich: true): a CKEditor field `rich` with nested entries of the type "textBlock" (null without craftcms/ckeditor). */
    public ?object $rich = null;

    public Entry $entry;

    /** The shared draft (an Entry with draftId set). */
    public Entry $draft;

    public Asset $asset;

    /** @var list<int> the live entry's two cards, in order */
    public array $cardIds;

    /** A card that the shared draft owns primarily. */
    public int $draftCardId;

    /**
     * @param  bool  $rich  also a CKEditor field `rich` (needs craftcms/ckeditor; see RichTextEntriesTest)
     * @param  bool  $siteCards  the cards of `cards` exist only in their own site (propagation method
     *                           "none"); add the other sites before (see addSite())
     */
    public static function make(bool $rich = false, bool $siteCards = false): self
    {
        $c = new self;

        $blockText = self::field(new PlainText(['name' => 'Block text', 'handle' => 'blockText']));
        $blockType = new EntryType(['name' => 'Text block', 'handle' => 'textBlock']);
        $blockType->setFieldLayout(FieldLayout::createFromConfig([
            'type' => Entry::class,
            'tabs' => [['name' => 'Content', 'elements' => [
                ['type' => EntryTitleField::class, 'required' => false],
                ['type' => CustomField::class, 'fieldUid' => $blockText->uid],
            ]]],
        ]));
        EntryTypes::saveEntryType($blockType) || self::fail('block type', $blockType);

        $c->cards = new Matrix(['name' => 'Cards', 'handle' => 'cards', 'viewMode' => Matrix::VIEW_MODE_CARDS]);
        if ($siteCards) {
            $c->cards->propagationMethod = PropagationMethod::None;
        }
        $c->cards->setEntryTypes([$blockType->uid]);
        self::field($c->cards);
        $subtitle = self::field(new PlainText(['name' => 'Subtitle', 'handle' => 'subtitle']));
        $c->address = self::field(new Addresses(['name' => 'Address', 'handle' => 'address']));
        if ($rich && class_exists(\CraftCms\Ckeditor\Field::class)) {
            $c->rich = new \CraftCms\Ckeditor\Field(['name' => 'Rich', 'handle' => 'rich', 'toolbar' => ['bold', '|', 'createEntry']]);
            $c->rich->setEntryTypes([$blockType->uid]);
            self::field($c->rich);
        }

        $article = new EntryType(['name' => 'Article', 'handle' => 'article']);
        $article->setFieldLayout(FieldLayout::createFromConfig([
            'type' => Entry::class,
            'tabs' => [['name' => 'Content', 'elements' => [
                ['type' => EntryTitleField::class],
                ['type' => CustomField::class, 'fieldUid' => $subtitle->uid],
                ['type' => CustomField::class, 'fieldUid' => $c->cards->uid],
                ['type' => CustomField::class, 'fieldUid' => $c->address->uid],
                ...($c->rich ? [['type' => CustomField::class, 'fieldUid' => $c->rich->uid]] : []),
            ]]],
        ]));
        EntryTypes::saveEntryType($article) || self::fail('entry type', $article);

        $c->section = new Section(['name' => 'News', 'handle' => 'news', 'type' => SectionType::Channel]);
        $c->section->setSiteSettings(Sites::getAllSites(true)->map(fn ($site) => new SectionSiteSettings([
            'siteId' => $site->id,
            'hasUrls' => false,
        ]))->all());
        $c->section->setEntryTypes([$article]);
        Sections::saveSection($c->section) || self::fail('section', $c->section);

        $c->admin = User::find()->admin()->one() ?? throw new RuntimeException('Craft\'s test install has no admin.');
        $c->admin2 = self::user('admin2', admin: true);
        $c->viewer = self::user('viewer');
        $c->editor = self::user('editor');
        $uid = $c->section->uid;
        UserPermissions::saveUserPermissions($c->viewer->id, ['accessCp', "viewEntries:$uid", "viewPeerEntries:$uid", "viewPeerEntryDrafts:$uid"]);
        $c->setEditorCoEdit(true);

        $c->entry = new Entry;
        $c->entry->sectionId = $c->section->id;
        $c->entry->typeId = $article->id;
        $c->entry->authorId = $c->admin->id;
        $c->entry->title = 'Multiplayer test';
        Elements::saveElement($c->entry) || self::fail('entry', $c->entry);
        $c->cardIds = [];
        foreach (['First card', 'Second card'] as $i => $text) {
            $c->cardIds[] = $c->addCard($c->entry, $blockType, $text, $i + 1)->id;
        }

        $c->draft = Drafts::createDraft($c->entry, $c->admin->id, 'Collab session');
        $c->draftCardId = $c->addCard($c->draft, $blockType, 'Card of the shared draft', 3)->id;

        $volume = new Volume(['name' => 'Uploads', 'handle' => 'uploads', 'disk' => 'public', 'hasUrls' => true]);
        Volumes::saveVolume($volume) || self::fail('volume', $volume);
        $c->asset = new Asset;
        $c->asset->tempFilePath = tempnam(sys_get_temp_dir(), 'mp');
        file_put_contents($c->asset->tempFilePath, 'A text file for the asset room tests.');
        $c->asset->newFilename = 'notes.txt';
        $c->asset->newFolderId = Folders::getRootFolderByVolumeId($volume->id)->id;
        $c->asset->volumeId = $volume->id;
        $c->asset->avoidFilenameConflicts = true;
        $c->asset->ruleset->useScenario(AssetRules::SCENARIO_CREATE);
        Elements::saveElement($c->asset) || self::fail('asset', $c->asset);

        return $c;
    }

    /** Adds a site to the primary site's group, as MultiSiteSeeder does. Call it before make(). */
    public static function addSite(string $handle = 'de'): Site
    {
        $site = new Site([
            'groupId' => Sites::getPrimarySite()->groupId,
            'name' => strtoupper($handle),
            'handle' => $handle,
            'language' => 'de-CH',
            'hasUrls' => false,
            'baseUrl' => null,
            'enabled' => true,
        ]);
        Sites::saveSite($site) || self::fail("site $handle", $site);

        return $site;
    }

    /** Gives or takes the editor's co-edit permission; the editor keeps the News editor permissions. */
    public function setEditorCoEdit(bool $coEdit): void
    {
        UserPermissions::saveUserPermissions($this->editor->id, self::editorPermissions($this->section->uid, $coEdit));
    }

    /** Gives or takes the viewer's watch permission; the viewer keeps the view permissions of News. */
    public function setViewerWatch(bool $watch): void
    {
        $uid = $this->section->uid;
        UserPermissions::saveUserPermissions($this->viewer->id, ['accessCp', "viewEntries:$uid", "viewPeerEntries:$uid", "viewPeerEntryDrafts:$uid", ...($watch ? [Multiplayer::WATCH_PERMISSION] : [])]);
        UserPermissions::reset();
    }

    /**
     * The permissions of an editor of a section: its entries and the drafts of others, every site, and
     * with $coEdit the co-edit permission and its permission for the section. The e2e fixture editor-permissions.php uses this list too.
     *
     * @return list<string>
     */
    public static function editorPermissions(string $sectionUid, bool $coEdit): array
    {
        $permissions = ['accessCp'];
        foreach (['viewEntries', 'viewPeerEntries', 'viewPeerEntryDrafts', 'createEntries', 'saveEntries', 'savePeerEntries', 'savePeerEntryDrafts', 'deleteEntries', 'deletePeerEntries', 'deletePeerEntryDrafts'] as $p) {
            $permissions[] = "$p:$sectionUid";
        }
        foreach (Sites::getAllSites() as $site) {
            $permissions[] = "editSite:$site->uid";
        }
        if ($coEdit) {
            $permissions[] = Multiplayer::PERMISSION;
            $permissions[] = Multiplayer::sectionPermission($sectionUid);
        }

        return $permissions;
    }

    /** Adds a card to an owner (the entry or one of its drafts), as Craft's cards view does. */
    public function addCard(Entry $owner, ?EntryType $type = null, string $text = 'Card', int $sortOrder = 9): Entry
    {
        $card = new Entry;
        $card->fieldId = $this->cards->id;
        $card->setOwnerId($owner->id);
        $card->setPrimaryOwnerId($owner->id);
        $card->typeId = ($type ?? EntryTypes::getEntryTypeByHandle('textBlock'))->id;
        $card->siteId = $owner->siteId;
        $card->sortOrder = $sortOrder;
        $card->setFieldValue('blockText', $text);
        Elements::saveElement($card) || self::fail('card', $card);

        return $card;
    }

    /** Adds a nested entry to the CKEditor field `rich` of an owner, as its "create entry" button does. */
    public function addRichEntry(Entry $owner, string $text = 'Nested'): Entry
    {
        $entry = new Entry;
        $entry->fieldId = $this->rich->id;
        $entry->setOwnerId($owner->id);
        $entry->setPrimaryOwnerId($owner->id);
        $entry->typeId = EntryTypes::getEntryTypeByHandle('textBlock')->id;
        $entry->siteId = $owner->siteId;
        $entry->setFieldValue('blockText', $text);
        Elements::saveElement($entry) || self::fail('nested entry', $entry);

        return $entry;
    }

    private static function field(object $field): object
    {
        Fields::saveField($field) || self::fail("field {$field->handle}", $field);

        return $field;
    }

    private static function user(string $username, bool $admin = false): User
    {
        $user = new User;
        $user->username = $username;
        $user->email = "$username@example.com";
        $user->admin = $admin;
        // Active, as a user who signed in: the join check refuses users who are not active.
        $user->active = true;
        Elements::saveElement($user) || self::fail("user $username", $user);

        return $user;
    }

    private static function fail(string $what, object $model): never
    {
        throw new RuntimeException("$what: ".json_encode(method_exists($model, 'errors') ? $model->errors()->toArray() : []));
    }
}
