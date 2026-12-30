<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Tests;

use Illuminate\Broadcasting\Broadcasters\Broadcaster;
use Illuminate\Broadcasting\Broadcasters\UsePusherChannelConventions;
use Symfony\Component\HttpKernel\Exception\AccessDeniedHttpException;

/**
 * A broadcaster with the channel auth of Laravel's PusherBroadcaster, without the Pusher SDK (the plugin
 * does not require it): the same channel check, and a presence answer that is signed as Pusher signs it,
 * with a fake key and secret. It sends nothing.
 */
final class SigningBroadcaster extends Broadcaster
{
    use UsePusherChannelConventions;

    public const string KEY = 'test-key';

    public const string SECRET = 'test-secret';

    /** Registers the driver `signing` and makes it the default broadcast connection. */
    public static function register(): void
    {
        app('Illuminate\Broadcasting\BroadcastManager')->extend('signing', fn () => new SigningBroadcaster);
        config([
            'broadcasting.default' => 'signing-test',
            'broadcasting.connections.signing-test' => ['driver' => 'signing'],
        ]);
    }

    /** The same checks as PusherBroadcaster::auth(). */
    public function auth($request)
    {
        if (! is_string($request->channel_name)) {
            throw new AccessDeniedHttpException;
        }
        $channelName = $this->normalizeChannelName($request->channel_name);
        if ($this->isGuardedChannel($request->channel_name) && ! $this->retrieveUser($request, $channelName)) {
            throw new AccessDeniedHttpException;
        }

        return parent::verifyUserCanAccessChannel($request, $channelName);
    }

    /** A presence answer as Pusher's authorizePresenceChannel() makes it. */
    public function validAuthenticationResponse($request, $result)
    {
        $user = $this->retrieveUser($request, $this->normalizeChannelName($request->channel_name));
        $channelData = json_encode(['user_id' => $user->getAuthIdentifier(), 'user_info' => $result]);

        return [
            'auth' => self::KEY.':'.self::signature($request->socket_id, $request->channel_name, $channelData),
            'channel_data' => $channelData,
        ];
    }

    public static function signature(string $socketId, string $channel, string $channelData): string
    {
        return hash_hmac('sha256', "$socketId:$channel:$channelData", self::SECRET);
    }

    public function broadcast(array $channels, $event, array $payload = []): void {}
}
