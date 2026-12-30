<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Rooms;

use Anvildev\Multiplayer\Multiplayer;

/**
 * How the browser reaches the WebSocket: Laravel Echo's options for the app's broadcast connection.
 * The config endpoint (ConfigController) sends them to the pages, and the diagnostics (Diagnostics)
 * check the same values. Never a secret.
 */
final class ClientConnection
{
    /**
     * Laravel Echo's options, or null when the broadcaster has no Pusher protocol.
     *
     * @return array{echo: array<string, mixed>, limits: array<string, mixed>}|null
     */
    public static function options(): ?array
    {
        $name = config('broadcasting.default');
        $connection = (array) config("broadcasting.connections.$name", []);
        $driver = $connection['driver'] ?? null;

        // Presence channels and client events need the Pusher protocol (Reverb, Pusher, Soketi, Ably).
        if (! in_array($driver, RoomMessages::SOCKET_DRIVERS, true) || empty($connection['key'])) {
            return null;
        }

        // Ably through its Pusher protocol adapter: Laravel's `ably` driver signs channel auth the
        // Pusher way, and maps `presence-` to Ably's `presence:` namespace as the adapter does. The
        // browser uses Echo's Pusher connector on Ably's endpoint with the public part of the key.
        if ($driver === 'ably') {
            $publicKey = strstr((string) $connection['key'], ':', true);
            if ($publicKey === false || $publicKey === '') {
                return null;
            }

            return [
                'echo' => [
                    'broadcaster' => 'pusher',
                    'key' => $publicKey,
                    'cluster' => 'mt1',
                    'wsHost' => 'realtime-pusher.ably.io',
                    'wsPort' => 443,
                    'wssPort' => 443,
                    'forceTLS' => true,
                    'disableStats' => true,
                    'enabledTransports' => ['ws', 'wss'],
                ],
                'limits' => ['rate' => RoomMessages::clientEventRate($driver, $publicKey)],
            ];
        }

        $options = (array) ($connection['options'] ?? []);
        $settings = Multiplayer::settings();
        $host = $settings->clientHost ?? ($options['host'] ?? null);

        // Pusher's cloud: the cluster finds the host. Laravel's default `host` for Pusher is the REST
        // host (api-<cluster>.pusher.com), not a WebSocket host, so a pusher.com host means the cloud.
        // Any other host is a server with the Pusher protocol: Reverb, Soketi, or another.
        $cloud = $driver === 'pusher' && ($host === null || $host === '' || str_ends_with((string) $host, '.pusher.com'));

        if ($cloud) {
            return [
                'echo' => array_filter([
                    'broadcaster' => 'pusher',
                    'key' => $connection['key'],
                    'cluster' => $options['cluster'] ?? 'mt1',
                    'forceTLS' => true,
                ], fn ($value) => $value !== null),
                'limits' => ['rate' => RoomMessages::clientEventRate($driver, (string) $connection['key'])],
            ];
        }

        $tls = ($settings->clientScheme ?? ($options['scheme'] ?? 'https')) === 'https';
        $port = $settings->clientPort ?? (int) ($options['port'] ?? ($tls ? 443 : 80));

        return [
            'echo' => array_filter([
                // Echo's `reverb` and `pusher` connectors speak the same protocol; with a host, both work.
                'broadcaster' => $driver,
                'key' => $connection['key'],
                // pusher-js needs a cluster even with its own host; it is not used then.
                'cluster' => $options['cluster'] ?? ($driver === 'pusher' ? 'mt1' : null),
                'wsHost' => $host,
                'wsPort' => $port,
                'wssPort' => $port,
                'forceTLS' => $tls,
                'enabledTransports' => ['ws', 'wss'],
            ], fn ($value) => $value !== null),
            'limits' => ['rate' => RoomMessages::clientEventRate($driver, (string) $connection['key'])],
        ];
    }
}
