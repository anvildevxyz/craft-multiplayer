<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Rooms;

use CraftCms\Cms\Element\Contracts\ElementInterface;

/**
 * One kind of co-editing room: one entry of the table in Rooms::kinds(). The control panel script gets
 * the table from `/multiplayer/config` (toArray()), so it does not repeat it.
 */
final readonly class RoomKind
{
    /**
     * @param  string  $name  The kind in the room name: multiplayer.{name}.{id}.{siteId}
     * @param  class-string<ElementInterface>  $elementType  The element type of the room's edit page.
     * @param  string  $setting  The Settings property that turns this kind on.
     * @param  int|null  $site  A fixed site ID for elements that are not localized (one room for all
     *                          sites), or null: the element's site.
     * @param  bool  $shared  A room of a shared draft: the ID in the room name is the draft ID.
     * @param  bool  $provisional  A room of a canonical element whose members autosave into their own
     *                             provisional drafts. Its edit page can show such a draft.
     */
    public function __construct(
        public string $name,
        public string $elementType,
        public string $setting,
        public ?int $site = null,
        public bool $shared = false,
        public bool $provisional = false,
    ) {}

    /** Rooms with drafts: the members' autosave stores the content, and "Save" applies it. */
    public function hasDrafts(): bool
    {
        return $this->shared || $this->provisional;
    }

    /**
     * The kind for the control panel script, with `enabled` from the settings.
     *
     * @return array{name: string, type: string, site: int|null, shared: bool, provisional: bool, enabled: bool}
     */
    public function toArray(bool $enabled): array
    {
        return [
            'name' => $this->name,
            'type' => $this->elementType,
            'site' => $this->site,
            'shared' => $this->shared,
            'provisional' => $this->provisional,
            'enabled' => $enabled,
        ];
    }
}
