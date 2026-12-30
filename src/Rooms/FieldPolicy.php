<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Rooms;

use CraftCms\Cms\Element\Contracts\ElementInterface;
use CraftCms\Cms\Field\ContentBlock;
use CraftCms\Cms\Field\Contracts\FieldInterface;
use CraftCms\Cms\Field\Exceptions\FieldNotFoundException;
use CraftCms\Cms\Field\Matrix;
use CraftCms\Cms\FieldLayout\FieldLayout;
use CraftCms\Cms\FieldLayout\LayoutElements\BaseField;
use CraftCms\Cms\FieldLayout\LayoutElements\CustomField;
use CraftCms\Cms\User\Contracts\CraftUser;
use CraftCms\Cms\User\Elements\User;

/**
 * The protected fields of a member: the fields of a room's element that the field layout's conditions
 * hide from the user (`hidden`) or make read-only for the user (`readonly`). The server puts them in the
 * member's presence data, so every member knows them, and the member cannot fake them.
 *
 * A path is the form path of the field, as the page script names it: the parts of Craft's control path
 * joined with dots (`title`, `fields.summary`). Nested layouts count too, at every depth:
 *
 *   fields.{cb}.fields.{x}               a field in a Content Block
 *   fields.{matrix}.entries.*.fields.{x} a field in a Matrix entry type in inline view (* is any entry)
 *   element:*|fields.{x}                 a field of a nested entry in a slideout (Matrix in cards or
 *                                        index view, Addresses, entries in CKEditor): the slideout scope
 *                                        of any nested entry
 *   ….**.fields.{x}                      ** is any number of parts: an entry type that nests itself
 *
 * A path covers the paths below it in the same form: a protected Content Block protects its fields, and
 * a protected Matrix field in inline view protects its entries. A protected field whose nested entries
 * open in slideouts (a Matrix field in cards or index view) protects only its list of entries: a
 * slideout is a scope of its own, and only the conditions of the nested entry's own layout protect its
 * fields. The paths do not name the entry type: a field of one entry type of a Matrix field counts for
 * all its entry types with a field of that handle, and a field of a slideout counts for every slideout.
 *
 * Only user conditions differ between members. Conditions on the element's own values are the same for
 * every member, so they protect nothing here.
 */
final class FieldPolicy
{
    public const string READONLY = 'readonly';

    public const string HIDDEN = 'hidden';

    /** The paths of the fields in the slideout of any nested entry. */
    public const string SLIDEOUT = 'element:*|';

    /**
     * The fields that are hidden or read-only for the user: path → `hidden` or `readonly`. A field on a
     * hidden tab is hidden. Empty for an admin without conditions, and for a user that every condition
     * matches.
     *
     * @return array<string, string>
     */
    public function protectedPaths(CraftUser $user, ElementInterface $element): array
    {
        return $this->scan($user, $element)[0];
    }

    /**
     * Walks the element's layout: the protected paths, and for the path of each custom field the IDs of
     * the fields there (entry types of one Matrix field can have other fields at the same path).
     *
     * @return array{0: array<string, string>, 1: array<string, array<int, true>>}
     */
    private function scan(CraftUser $user, ElementInterface $element): array
    {
        $paths = [];
        $fields = [];
        $done = [];
        $layout = $element->getFieldLayout();
        if ($layout !== null) {
            $this->walk($user->asElement(), $layout, '', [], $paths, $done, $fields);
            ksort($paths);
        }

        return [$paths, $fields];
    }

    /**
     * Adds the protected fields of a layout, with their paths under $prefix.
     *
     * @param  array<string|int, string>  $stack  the layouts above this one, with their prefixes: an
     *                                            entry type can nest itself
     * @param  array<string, string>  $paths
     * @param  array<string, true>  $done  the layouts that were walked under a prefix already: many fields
     *                                     can share one entry type
     * @param  array<string, array<int, true>>  $fields  for each custom field's path: the field IDs
     */
    private function walk(User $person, FieldLayout $layout, string $prefix, array $stack, array &$paths, array &$done, array &$fields): void
    {
        $key = $layout->uid ?? spl_object_id($layout);
        if (isset($stack[$key]) && self::scopeOf($stack[$key]) === self::scopeOf($prefix)) {
            // The layout nests itself in the same form. Its fields count at any depth below its first
            // place, once.
            if (str_contains($prefix, '**')) {
                return;
            }
            $prefix = $stack[$key].'**.';
        } else {
            // A new layout, or one that comes again in a slideout: a form of its own, with its own paths.
            $stack[$key] = $prefix;
        }
        if (isset($done["$key@$prefix"])) {
            return;
        }
        $done["$key@$prefix"] = true;

        foreach ($layout->getTabs() as $tab) {
            $tabHidden = ! $this->matches($tab->getUserCondition(), $person);
            foreach ($tab->getElements() as $component) {
                if (! $component instanceof BaseField) {
                    continue;
                }
                $path = $prefix.($component instanceof CustomField ? 'fields.' : '').$component->attribute();
                $field = $component instanceof CustomField ? self::fieldOf($component) : null;
                if ($field !== null) {
                    $fields[$path][(int) $field->id] = true;
                }
                // Native fields too (Title, Alt, Email ...): the page script syncs their values as well.
                if ($tabHidden || ! $this->matches($component->getUserCondition(), $person)) {
                    $paths[$path] = self::HIDDEN;

                    continue;
                }
                if (method_exists($component, 'getEditCondition') && ! $this->matches($component->getEditCondition(), $person)) {
                    $paths[$path] ??= self::READONLY;
                }
                if ($field !== null) {
                    $this->walkNested($person, $field, $path, $stack, $paths, $done, $fields);
                }
            }
        }
    }

    /**
     * Walks the layouts of a field's nested content: Matrix entry types, Content Blocks, Addresses.
     *
     * @param  array<string|int, string>  $stack
     * @param  array<string, string>  $paths
     * @param  array<string, true>  $done
     * @param  array<string, array<int, true>>  $fields
     */
    private function walkNested(User $person, FieldInterface $field, string $path, array $stack, array &$paths, array &$done, array &$fields): void
    {
        if (! method_exists($field, 'getFieldLayoutProviders')) {
            return;
        }

        // Inline content has its controls in the page's form, under the field's path. Other nested
        // entries open in a slideout, which is a scope of its own.
        $prefix = match (true) {
            $field instanceof ContentBlock => "$path.",
            $field instanceof Matrix && $field->viewMode === Matrix::VIEW_MODE_BLOCKS => "$path.entries.*.",
            default => self::SLIDEOUT,
        };
        foreach ($field->getFieldLayoutProviders() as $provider) {
            $nested = $provider->getFieldLayout();
            if ($nested instanceof FieldLayout) {
                $this->walk($person, $nested, $prefix, $stack, $paths, $done, $fields);
            }
        }
    }

    /** The field of a layout element, or null when the field does not exist any more. */
    private static function fieldOf(CustomField $component): ?FieldInterface
    {
        try {
            return $component->getField();
        } catch (FieldNotFoundException) {
            return null;
        }
    }

    /**
     * Tells if the field with this ID is protected for the user at a place in the room's own form (not
     * in a slideout): the field itself, or a field above it (a Content Block, an inline Matrix field).
     * The paths come from the layout: a layout can give a field a handle of its own.
     */
    public function protectsField(CraftUser $user, ElementInterface $element, int $fieldId): bool
    {
        [$protected, $fields] = $this->scan($user, $element);
        foreach ($fields as $path => $ids) {
            if (isset($ids[$fieldId]) && array_any(array_keys($protected), fn (string $pattern) => self::covers($pattern, $path))) {
                return true;
            }
        }

        return false;
    }

    /**
     * Tells if a protected path of the room's own form covers a form path: the path is the field of the
     * pattern or a path below it. `*` is one part, `**` any number of parts. As covers() in
     * resources/js/policy.js, without the slideout scopes.
     */
    public static function covers(string $pattern, string $path): bool
    {
        return ! str_contains($pattern, '|') && self::coversParts(explode('.', $pattern), explode('.', $path));
    }

    /**
     * @param  list<string>  $pattern
     * @param  list<string>  $parts
     */
    private static function coversParts(array $pattern, array $parts, int $p = 0, int $k = 0): bool
    {
        if ($p === count($pattern)) {
            return true;
        }
        if ($pattern[$p] === '**') {
            for ($skip = $k; $skip <= count($parts); $skip++) {
                if (self::coversParts($pattern, $parts, $p + 1, $skip)) {
                    return true;
                }
            }

            return false;
        }

        return $k < count($parts) && ($pattern[$p] === '*' || $pattern[$p] === $parts[$k]) && self::coversParts($pattern, $parts, $p + 1, $k + 1);
    }

    /** The scope part of a prefix: `element:*` in a slideout, '' in the room's own form. */
    private static function scopeOf(string $prefix): string
    {
        $bar = strpos($prefix, '|');

        return $bar === false ? '' : substr($prefix, 0, $bar);
    }

    private function matches(mixed $condition, User $person): bool
    {
        return $condition === null || $condition->matchElement($person);
    }
}
