<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Rooms;

use Anvildev\Multiplayer\Multiplayer;
use Anvildev\Multiplayer\Settings;
use CraftCms\Cms\Element\Contracts\ElementInterface;
use CraftCms\Cms\Element\Events\ElementEditorPayloadResolving;
use CraftCms\Cms\Entry\Elements\Entry;
use CraftCms\Cms\Section\Data\Section;
use CraftCms\Cms\Support\Facades\Sites;
use CraftCms\Cms\Ui\Controls\Choice;
use CraftCms\Cms\User\Contracts\CraftUser;
use Closure;
use Illuminate\Support\Facades\Gate;
use RuntimeException;

use function CraftCms\Cms\currentUser;

/**
 * The co-edit scope: the sections, entry types and sites where users co-edit entries (the settings
 * `sections`, `entryTypes`, `sites` and `newSections`), and the co-edit permission of each section. The
 * join rule refuses an entry out of the scope, or of a section without the user's permission. The edit
 * page gets both in its props (`multiplayer.inScope`, `multiplayer.denied`). Not the same as a form's
 * scope in the browser (see CONTEXT.md).
 *
 * Only entries (shared drafts and live entries) have a co-edit scope. A nested entry (a Matrix block
 * on its own edit page) belongs to the section of its top owner entry; with no owner entry, it has no
 * section, and only its entry type and site count.
 */
final class CoEditScope
{
    /** Tells if the scope lets users co-edit this element in this site. */
    public static function allows(ElementInterface $element, int $siteId): bool
    {
        if (! $element instanceof Entry) {
            return true;
        }

        $settings = Multiplayer::settings();
        $site = Sites::getSiteById($siteId, withDisabled: true);
        if ($site === null || ! $settings->inScope('sites', (string) $site->uid)
            || ! $settings->inScope('entryTypes', (string) $element->getType()->uid)) {
            return false;
        }
        if (Settings::scopeList($settings->sections) === Choice::ALL_VALUE) {
            return true;
        }
        return self::sectionPasses($element, fn (Section $section) => $settings->inScope('sections', (string) $section->uid), unknown: false);
    }

    /**
     * Tells if the user has the co-edit permission of the element's section (Multiplayer::sectionPermission()).
     * Elements other than entries, and entries with no section, need none.
     */
    public static function permits(CraftUser $user, ElementInterface $element): bool
    {
        // Admins have every permission: no owner walk.
        if (! $element instanceof Entry || $user->isAdmin()) {
            return true;
        }

        // An owner that Craft cannot load is not a missing permission: Craft's own save checks still run.
        return self::sectionPasses($element, fn (Section $section) => Gate::forUser($user)->allows(Multiplayer::sectionPermission((string) $section->uid)), unknown: true);
    }

    /**
     * Tells the edit page if its entry is in the scope, if the user lacks the section's permission, and if
     * the user may watch (ElementEditorPayloadResolving). A read-only page starts a session only with
     * `watch`: the join rule then gives the role.
     */
    public static function payload(ElementEditorPayloadResolving $event): void
    {
        $user = currentUser();
        $element = $event->element;
        $watch = $user !== null && Rooms::mayWatchPage($user, $element);
        $data = $watch ? ['watch' => true] : [];
        if ($element instanceof Entry) {
            $data = ['inScope' => self::allows($element, (int) $element->siteId), ...$data];
            // Out of the scope, the page starts no session. A user without the global permission gets the
            // reason from the config endpoint.
            // A user who may watch and may not save the entry joins as a watcher: no denial.
            if ($data['inScope'] && $user !== null && Gate::forUser($user)->allows(Multiplayer::PERMISSION) && ! self::permits($user, $element)
                && (! $watch || Gate::forUser($user)->allows('save', $element))) {
                $data['denied'] = 'section';
            }
        }
        if ($data) {
            $event->data['multiplayer'] = $data;
        }
    }

    /**
     * Tells if the section of the entry, or of its top owner entry, passes the test. An entry with no
     * section (the top owner is not an entry) passes. For one whose owner Craft cannot load (deleted, or
     * not in this site), the answer is $unknown.
     *
     * @param  Closure(Section): bool  $test
     */
    private static function sectionPasses(Entry $entry, Closure $test, bool $unknown): bool
    {
        try {
            $root = $entry->getRootOwner();
        } catch (RuntimeException) {
            return $unknown;
        }
        $section = $root instanceof Entry ? $root->getSection() : null;

        return $section === null || $test($section);
    }
}
