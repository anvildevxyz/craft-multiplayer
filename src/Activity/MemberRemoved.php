<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Activity;

/** A moderator removed one member from a live session. */
final class MemberRemoved extends ModerationActivity
{
    protected const string LABEL = 'Removed a member from a live session';

    protected const string ICON = 'user-xmark';
}
