<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Activity;

/** A moderator ended a live session for everyone in the room. */
final class SessionEnded extends ModerationActivity
{
    protected const string LABEL = 'Ended a live session';

    protected const string ICON = 'circle-stop';
}
