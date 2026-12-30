<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Activity;

use Anvildev\Multiplayer\Multiplayer;
use CraftCms\Cms\Activity\ActivityEventType;
use CraftCms\Cms\Activity\Data\ActivitySource;
use CraftCms\Cms\Element\Contracts\ElementInterface;
use CraftCms\Cms\User\Contracts\CraftUser;

/**
 * A moderator action in Craft's activity log: the moderator is the actor, the room's element the
 * subject, and the data has the room (and the removed user).
 */
abstract class ModerationActivity extends ActivityEventType
{
    /** @param  array<string, mixed>  $data */
    public function __construct(CraftUser $moderator, ElementInterface $element, private readonly array $data)
    {
        parent::__construct(subject: $element, actor: $moderator);
    }

    #[\Override]
    public function data(): array
    {
        return $this->data;
    }

    #[\Override]
    public static function source(): ActivitySource
    {
        return ActivitySource::fromPlugin(Multiplayer::getInstance());
    }
}
