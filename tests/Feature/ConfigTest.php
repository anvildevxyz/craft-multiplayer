<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Http\ConfigController;
use Anvildev\Multiplayer\Multiplayer;
use CraftCms\Cms\Cms;
use CraftCms\Cms\Entry\Elements\Entry;
use CraftCms\Cms\User\Elements\User;

// The config endpoint's WebSocket options for each kind of server.

beforeEach(function () {
    auth(Cms::config()->security->getAuthGuard())->setUser(User::find()->admin()->one());
    Multiplayer::settings()->transport = 'auto';
});

function configAnswer(array $connection): array
{
    useBroadcaster($connection);

    return json_decode(app(ConfigController::class)()->getContent(), true);
}

it('sends only the cluster for Pusher cloud, with 8 events a second', function () {
    $a = configAnswer(['driver' => 'pusher', 'key' => 'k', 'options' => ['cluster' => 'eu', 'host' => 'api-eu.pusher.com', 'port' => 443, 'scheme' => 'https']]);

    expect($a['echo']['cluster'])->toBe('eu')
        ->and($a['echo'])->not->toHaveKey('wsHost')
        ->and($a['limits']['rate'])->toBe(8);
});

it('sends the host and port of a self-hosted Pusher-protocol server', function () {
    $a = configAnswer(['driver' => 'pusher', 'key' => 'k', 'options' => ['host' => 'ws.example.test', 'port' => 6001, 'scheme' => 'https']]);

    expect($a['echo']['wsHost'])->toBe('ws.example.test')
        ->and($a['echo']['wssPort'])->toBe(6001)
        ->and($a['echo']['forceTLS'])->toBeTrue();
});

it('lets clientHost, clientPort and clientScheme override the address', function () {
    $settings = Multiplayer::settings();
    $settings->clientHost = 'public.example.test';
    $settings->clientPort = 443;
    $soketi = ['driver' => 'pusher', 'key' => 'k', 'options' => ['host' => 'soketi', 'port' => 6001, 'scheme' => 'http']];

    $a = configAnswer($soketi);
    expect($a['echo']['wsHost'])->toBe('public.example.test')
        ->and($a['echo']['wssPort'])->toBe(443)
        ->and($a['echo']['forceTLS'])->toBeFalse();

    $settings->clientScheme = 'https';
    expect(configAnswer($soketi)['echo']['forceTLS'])->toBeTrue();
});

it('sends the Reverb host', function () {
    $a = configAnswer(['driver' => 'reverb', 'key' => 'k', 'options' => ['host' => 'reverb.example.test', 'port' => 8080, 'scheme' => 'https']]);

    expect($a['echo']['broadcaster'])->toBe('reverb')
        ->and($a['echo']['wsHost'])->toBe('reverb.example.test');
});

it('sends the Ably adapter endpoint and the public key, never the secret', function () {
    $a = configAnswer(['driver' => 'ably', 'key' => 'appid.keyid:the-secret']);

    expect($a['echo']['key'])->toBe('appid.keyid')
        ->and($a['echo']['wsHost'])->toBe('realtime-pusher.ably.io')
        ->and(json_encode($a))->not->toContain('the-secret')
        ->and($a['limits']['rate'])->toBe(12);
});

it('uses the HTTP relay for an Ably key without a secret part', function () {
    expect(configAnswer(['driver' => 'ably', 'key' => 'no-secret-part'])['mode'])->toBe('http');
});

it('uses the HTTP relay without a WebSocket broadcaster', function () {
    expect(configAnswer(['driver' => 'log'])['mode'])->toBe('http');
});

it('turns co-editing off with transport echo and no WebSocket broadcaster', function () {
    Multiplayer::settings()->transport = 'echo';

    expect(configAnswer(['driver' => 'log'])['enabled'])->toBeFalse();
});

it('sends the table of room kinds in every answer, with the settings that turn them on', function () {
    $settings = Multiplayer::settings();
    $settings->assets = false;
    $on = configAnswer(['driver' => 'pusher', 'key' => 'k', 'options' => ['cluster' => 'eu']]);
    $settings->transport = 'off';
    $off = json_decode(app(ConfigController::class)()->getContent(), true);

    $byName = array_column($on['kinds'], null, 'name');
    expect(array_keys($byName))->toBe(['draft', 'entry', 'asset', 'user'])
        ->and($byName['draft'])->toMatchArray(['type' => Entry::class, 'shared' => true, 'provisional' => false, 'site' => null, 'enabled' => true])
        ->and($byName['entry'])->toMatchArray(['type' => Entry::class, 'shared' => false, 'provisional' => true])
        ->and($byName['asset']['enabled'])->toBeFalse()
        ->and($byName['user'])->toMatchArray(['type' => User::class, 'site' => 1])
        ->and($off['enabled'])->toBeFalse()
        ->and($off['kinds'])->toBe($on['kinds']);
});
