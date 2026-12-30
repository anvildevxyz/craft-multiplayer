<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Activity;

/** A moderator ended another member's claim of a field. */
final class ClaimEnded extends ModerationActivity
{
    protected const string LABEL = 'Ended a claim';

    protected const string ICON = 'unlock';
}
