<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Http;

use Anvildev\Multiplayer\Rooms\Rooms;
use CraftCms\Cms\FieldLayout\FieldLayoutCompiler;
use CraftCms\Cms\Ui\UiContext;
use CraftCms\Cms\Ui\UiResolver;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;

/**
 * The stored values of some form paths of a room's element, as Craft's form renderers have them: the
 * fields of the field layout, and the fields of the sidebar.
 *
 * After a change from outside the room (SaveListener::changedOutside()), one member loads the changed
 * values here and writes them into its form. Its bindings send them to the room like an edit, so every
 * member gets them, and the next autosave stores them again instead of the room's old values.
 */
class StoredController
{
    private const int MAX_PATHS = 200;

    public function __invoke(Request $request, Rooms $rooms, FieldLayoutCompiler $compiler, UiResolver $resolver): JsonResponse
    {
        $user = RoomRequest::user();
        [, $kind, $id, $siteId] = RoomRequest::room($request);
        $element = $rooms->editable($user, $kind, $id, $siteId);
        abort_if($element === null, 403);

        $paths = $request->input('paths', []);
        abort_unless(is_array($paths) && array_is_list($paths) && count($paths) <= self::MAX_PATHS, 422);

        $layout = $element->getFieldLayout();
        abort_if($layout === null, 404);

        // The same values as the edit page: Craft's edit controller compiles the layout the same way,
        // and the sidebar (slug, dates, authors, status) is a second form with its own values.
        $context = new UiContext(namespace: []);
        $values = $compiler->compile($layout, $element, $context)->values;
        $sidebar = $element->sidebarUi($context);
        if ($sidebar !== null) {
            $values += $resolver->resolve($sidebar, $context)->values;
        }

        $out = [];
        foreach ($paths as $path) {
            if (! is_array($path) || ! array_is_list($path) || $path === [] || count($path) > 10) {
                continue;
            }
            $node = $values;
            foreach ($path as $segment) {
                // A segment is a key: a string or an integer. Any other path is skipped, as a long one.
                if ((! is_string($segment) && ! is_int($segment)) || ! is_array($node) || ! array_key_exists((string) $segment, $node)) {
                    continue 2;
                }
                $node = $node[(string) $segment];
            }
            $out[] = ['path' => array_map('strval', $path), 'value' => $node];
        }

        return new JsonResponse(['values' => $out]);
    }
}
