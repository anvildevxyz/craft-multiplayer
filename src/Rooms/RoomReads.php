<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Rooms;

use CraftCms\Cms\User\Contracts\CraftUser;
use Throwable;

/**
 * The cache reads of the listeners that run in every element save (SaveListener, RichTextEntries). A
 * cache store that fails must not fail the save: the error is reported, and the element counts as one
 * without a room. The class that uses this has the properties $active and $memberships.
 */
trait RoomReads
{
    /** True when the root element had a room recently (ActiveRooms: one cache read). */
    private function hadRoom(int $rootId): bool
    {
        try {
            return $this->active->has($rootId);
        } catch (Throwable $e) {
            report($e);

            return false;
        }
    }

    /** True when the nested element had a room of its own recently (ActiveRooms::hasNested()). */
    private function nestedHadRoom(int $id): bool
    {
        try {
            return $this->active->hasNested($id);
        } catch (Throwable $e) {
            report($e);

            return false;
        }
    }

    /**
     * The signed-in user when they are a member of the room (they joined it, Memberships), else null. A
     * console command or a queue job has no user.
     */
    private function member(string $room): ?CraftUser
    {
        $user = Rooms::signedIn();
        try {
            return $user !== null && $this->memberships->has((int) $user->getCraftUserId(), $room) ? $user : null;
        } catch (Throwable $e) {
            report($e);

            return null;
        }
    }

    /** True when a page of the signed-in user is in the room now (Memberships::isCurrent()). */
    private function inRoom(string $room): bool
    {
        $user = Rooms::signedIn();
        try {
            return $user !== null && $this->memberships->isCurrent((int) $user->getCraftUserId(), $room);
        } catch (Throwable $e) {
            report($e);

            return false;
        }
    }
}
