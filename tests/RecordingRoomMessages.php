<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Tests;

use Anvildev\Multiplayer\Rooms\RoomMessages;

/** A RoomMessages that keeps the server messages, and sends nothing. */
final class RecordingRoomMessages extends RoomMessages
{
    /** @var list<array{string, array<string, mixed>}> each message with its room */
    public array $sent = [];

    /** A new instance that the container gives to every class that sends room messages. */
    public static function bind(): self
    {
        $messages = new self;
        app()->instance(RoomMessages::class, $messages);
        app()->forgetScopedInstances();

        return $messages;
    }

    /** False: as when no path takes the message (the broadcaster and the relay cache are down). */
    public bool $delivers = true;

    public function send(string $room, array $message): bool
    {
        $this->sent[] = [$room, $message];

        return $this->delivers;
    }
}
