<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Rooms;

use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Log;
use Throwable;

/**
 * The HTTP API of a broadcaster with the Pusher protocol (Reverb, Pusher, Soketi): which room channels
 * have users, and which users. The RoomRegistry asks it for the members on the WebSocket.
 *
 *   GET /apps/{appId}/channels?filter_by_prefix=presence-multiplayer.&info=user_count
 *   GET /apps/{appId}/channels/{channel}/users
 *
 * Each request is signed with the app secret, as the Pusher SDK signs it. A broadcaster that does not
 * answer in TIMEOUT seconds, or answers with an error, gives null: the caller uses another source.
 * Ably has no such API: forConnection() gives null for it.
 */
final class PresenceApi
{
    /** Seconds to wait for an answer. */
    private const float TIMEOUT = 2.0;

    /** The drivers with the Pusher protocol's HTTP API. */
    private const array DRIVERS = ['reverb', 'pusher'];

    /**
     * @param  string  $baseUrl  scheme, host and port (and the server's path prefix, if any)
     * @param  array<string, mixed>  $clientOptions  Guzzle options of the connection, for example `verify`
     */
    public function __construct(
        private readonly string $baseUrl,
        private readonly string $appId,
        private readonly string $key,
        private readonly string $secret,
        private readonly array $clientOptions = [],
    ) {}

    /** The API of the app's default broadcast connection, or null when it has none. */
    public static function forConnection(): ?self
    {
        $name = config('broadcasting.default');
        $connection = (array) config("broadcasting.connections.$name", []);
        if (! in_array($connection['driver'] ?? null, self::DRIVERS, true)) {
            return null;
        }
        foreach (['key', 'secret', 'app_id'] as $required) {
            if (! is_scalar($connection[$required] ?? null) || (string) $connection[$required] === '') {
                return null;
            }
        }

        $options = (array) ($connection['options'] ?? []);
        // Pusher's cloud: the REST host of the cluster. Other servers: the connection's host.
        $host = preg_replace('#^https?://#', '', (string) ($options['host'] ?? ''));
        if ($host === '') {
            $host = 'api-'.($options['cluster'] ?? 'mt1').'.pusher.com';
        }
        $scheme = (string) ($options['scheme'] ?? 'https');
        $port = (int) ($options['port'] ?? ($scheme === 'https' ? 443 : 80));

        return new self(
            "$scheme://$host:$port".rtrim((string) ($options['path'] ?? ''), '/'),
            (string) $connection['app_id'],
            (string) $connection['key'],
            (string) $connection['secret'],
            (array) ($connection['client_options'] ?? []),
        );
    }

    /**
     * The room channels that have users: their room names (without `presence-`). Null when the
     * broadcaster does not answer.
     *
     * @return list<string>|null
     */
    public function rooms(): ?array
    {
        $answer = $this->get('/channels', ['filter_by_prefix' => 'presence-multiplayer.', 'info' => 'user_count']);
        if (! is_array($answer['channels'] ?? null)) {
            return null;
        }

        $rooms = [];
        foreach ($answer['channels'] as $channel => $info) {
            $room = substr((string) $channel, strlen('presence-'));
            $count = (int) (is_array($info) ? ($info['user_count'] ?? 0) : 0);
            if (Rooms::owns($room) && $count > 0) {
                $rooms[] = $room;
            }
        }

        return $rooms;
    }

    /**
     * The IDs of the users in a room. Null when the broadcaster does not answer. A channel that the
     * broadcaster does not know (404: Reverb, when nobody is subscribed) has no users.
     *
     * @return list<int>|null
     */
    public function users(string $room): ?array
    {
        $answer = $this->get("/channels/presence-$room/users", [], ['users' => []]);
        if (! is_array($answer['users'] ?? null)) {
            return null;
        }

        $users = [];
        foreach ($answer['users'] as $user) {
            $id = is_array($user) ? (int) ($user['id'] ?? 0) : 0;
            if ($id > 0) {
                $users[] = $id;
            }
        }

        return array_values(array_unique($users));
    }

    /**
     * A signed GET request to the app's API: the decoded answer, $notFound for a 404, or null.
     *
     * @param  array<string, string>  $query
     * @param  array<string, mixed>|null  $notFound
     * @return array<string, mixed>|null
     */
    private function get(string $path, array $query, ?array $notFound = null): ?array
    {
        $path = "/apps/$this->appId$path";
        $params = $query + [
            'auth_key' => $this->key,
            'auth_timestamp' => (string) time(),
            'auth_version' => '1.0',
        ];
        ksort($params);
        $signed = implode('&', array_map(fn (string $k, string $v) => "$k=$v", array_keys($params), $params));
        $params['auth_signature'] = hash_hmac('sha256', "GET\n$path\n$signed", $this->secret);

        try {
            $response = Http::withOptions($this->clientOptions)
                ->timeout(self::TIMEOUT)
                ->connectTimeout(self::TIMEOUT)
                ->acceptJson()
                ->get($this->baseUrl.$path, $params);
            if ($response->notFound() && $notFound !== null) {
                return $notFound;
            }
            if (! $response->successful()) {
                Log::warning("[multiplayer] The broadcaster's API answered $path with {$response->status()}.");

                return null;
            }
            $json = $response->json();

            return is_array($json) ? $json : null;
        } catch (Throwable $e) {
            Log::warning("[multiplayer] The broadcaster's API does not answer: {$e->getMessage()}");

            return null;
        }
    }
}
