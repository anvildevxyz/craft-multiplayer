<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Rooms;

use Anvildev\Multiplayer\Multiplayer;
use Anvildev\Multiplayer\Relay\Relay;
use Illuminate\Support\Facades\Broadcast;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Facades\RateLimiter;
use Throwable;

/**
 * Sends a message from the server to a co-editing room, on both transports: as the server event
 * `multiplayer.server` on the presence channel (Reverb, Pusher), and into the HTTP relay.
 *
 * Members cannot fake a server event: the broadcaster accepts client events only with the `client-`
 * prefix, and the relay keeps server batches apart (Relay::SERVER). A failure goes to the log.
 */
class RoomMessages
{
    public const string EVENT = 'multiplayer.server';

    /** The broadcast drivers with the Pusher protocol: presence channels and client events (Reverb, Pusher, Soketi, Ably). */
    public const array SOCKET_DRIVERS = ['reverb', 'pusher', 'ably'];

    /** The event of member messages from the HTTP relay, for the members on the WebSocket (see forward()). */
    public const string RELAY_EVENT = 'multiplayer.relay';

    /** The largest JSON of one event that the server broadcasts: Pusher refuses events over 10 KB. */
    public const int EVENT_BYTES = 9000;

    /**
     * The most events a minute that the server forwards for one user (see forward()): each one is a call
     * to the broadcaster, and a Pusher or Ably plan counts it. A page that types sends one event with a
     * request, and the largest message of a page has 2000 parts.
     */
    public const int FORWARDS_PER_MINUTE = 3000;

    /**
     * Sends a server message to the relay room and, with a WebSocket broadcaster, to the WebSocket room.
     *
     * False when the server could not send it (each failure goes to the log): the broadcast failed and
     * the relay room has no member, or the relay's cache store refused the message. Without a WebSocket
     * broadcaster, all members are in the relay room: an empty room has nobody to tell, which is no failure.
     *
     * @param  array<string, mixed>  $message
     */
    public function send(string $room, array $message): bool
    {
        try {
            $inRelay = app(Relay::class)->publish($room, $message);
            $failed = false;
        } catch (Throwable $e) {
            Log::warning("[multiplayer] Cannot send to the relay room $room: {$e->getMessage()}");
            $inRelay = false;
            $failed = true;
        }

        // A revoke can come from a change of the transport setting: the pages that joined before the
        // change are still on the WebSocket.
        $socket = ($message['t'] ?? null) === 'revoked' ? ClientConnection::options() !== null : self::hasSocket();
        if (! $socket) {
            return ! $failed;
        }

        return $this->broadcast($room, self::EVENT, $message) || $inRelay;
    }

    /**
     * Sends the messages of a member who fell back to the HTTP relay to the members on the WebSocket
     * (`auto` transport only). Their pages cannot read the relay, and the relay member cannot read the
     * WebSocket: this is one half of the bridge. The other half: a WebSocket page copies its own messages
     * into the relay while relay members are there (a mirror connection, never forwarded).
     *
     * The messages go in events of at most EVENT_BYTES, in order. A fallback page sends parts of at
     * most 6000 characters, so each message fits in one event. The caller asks mayForward() first.
     *
     * $exit: the last messages of a WebSocket page that leaves (ExitController). They go to the
     * WebSocket room with every transport that has one, and the receivers do not count the sender as a
     * relay member.
     *
     * @param  array{id: int, name: string}  $from
     * @param  list<array<string, mixed>>  $messages
     */
    public function forward(string $room, array $from, array $messages, bool $exit = false): void
    {
        if ($messages === [] || ! self::forwards($exit)) {
            return;
        }
        $from += $exit ? ['exit' => true] : [];
        // Each event carries the sender (with its protected fields), so it counts against the size.
        $empty = strlen((string) json_encode(['from' => $from, 'messages' => []]));

        $events = [];
        $batch = [];
        $bytes = $empty;
        foreach ($messages as $message) {
            // One more byte for the comma between two messages.
            $size = strlen((string) json_encode($message)) + 1;
            if ($batch !== [] && $bytes + $size > self::EVENT_BYTES) {
                $events[] = $batch;
                $batch = [];
                $bytes = $empty;
            }
            $batch[] = $message;
            $bytes += $size;
        }
        $events[] = $batch;
        foreach ($events as $batch) {
            $this->broadcast($room, self::RELAY_EVENT, ['from' => $from, 'messages' => $batch]);
        }
        RateLimiter::increment(self::forwardKey($from['id']), amount: count($events));
    }

    /**
     * False when the user used up the forwarded events of this minute (FORWARDS_PER_MINUTE). Always true
     * when forward() sends nothing with these settings.
     */
    public function mayForward(int $userId, bool $exit = false): bool
    {
        return ! self::forwards($exit) || ! RateLimiter::tooManyAttempts(self::forwardKey($userId), self::FORWARDS_PER_MINUTE);
    }

    /** True when forward() sends to the WebSocket room: see bridges(), and hasSocket() for an exit. */
    private static function forwards(bool $exit): bool
    {
        return $exit ? self::hasSocket() : self::bridges();
    }

    private static function forwardKey(int $userId): string
    {
        return "multiplayer-forward:$userId";
    }

    /**
     * True when pages can fall back from the WebSocket to the relay, so that both kinds of member can be
     * in one room: the `auto` transport with a WebSocket (hasSocket()).
     */
    public static function bridges(): bool
    {
        return Multiplayer::settings()->transport === 'auto' && self::hasSocket();
    }

    /**
     * True when members can be on a WebSocket: the `auto` or `echo` transport, and a broadcast connection
     * that the pages can use (ClientConnection::options(): the Pusher protocol, and a key). The same rule
     * as the config endpoint gives the pages. The only rule for a broadcast to a room.
     */
    public static function hasSocket(): bool
    {
        return in_array(Multiplayer::settings()->transport, ['auto', 'echo'], true) && ClientConnection::options() !== null;
    }

    /** @param  array<string, mixed>  $payload */
    private function broadcast(string $room, string $event, array $payload): bool
    {
        try {
            Broadcast::connection()->broadcast(["presence-$room"], $event, $payload);

            return true;
        } catch (Throwable $e) {
            Log::warning("[multiplayer] Cannot broadcast to the room $room: {$e->getMessage()}");

            return false;
        }
    }

    /**
     * The most messages a client may send in one second, or null for no limit.
     *
     * Pusher allows 10 client events per second. Reverb has a limit only when rate limiting is on,
     * and it counts every message (pings included), so keep a margin.
     */
    public static function clientEventRate(string $driver, string $key): ?int
    {
        $override = Multiplayer::settings()->clientEventRate;
        if ($override !== null) {
            return max(1, $override);
        }

        if ($driver === 'pusher') {
            return 8;
        }

        // Ably limits the messages that one connection publishes (15 a second on some plans).
        if ($driver === 'ably') {
            return 12;
        }

        $perSecond = self::reverbLimit($key);

        return $perSecond === null ? null : max(1, $perSecond - 2);
    }

    /**
     * The messages a second that Reverb's rate limit allows a connection of the app with this key, or
     * null when rate limiting is off (config/reverb.php).
     */
    public static function reverbLimit(string $key): ?int
    {
        foreach ((array) config('reverb.apps.apps', []) as $app) {
            $limit = (array) ($app['rate_limiting'] ?? []);
            if (($app['key'] ?? null) === $key && filter_var($limit['enabled'] ?? false, FILTER_VALIDATE_BOOL)) {
                return (int) floor(((int) ($limit['max_attempts'] ?? 60)) / max(1, (int) ($limit['decay_seconds'] ?? 60)));
            }
        }

        return null;
    }
}
