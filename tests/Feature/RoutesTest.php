<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Rooms\CardLists;
use Anvildev\Multiplayer\Rooms\Rooms;
use Anvildev\Multiplayer\Tests\Content;
use Anvildev\Multiplayer\Tests\SigningBroadcaster;
use CraftCms\Cms\Cms;
use CraftCms\Cms\Support\Facades\Users;
use Illuminate\Support\Facades\Route;

// The plugin's routes through the HTTP kernel, with their middleware (routes/actions.php). Craft registers
// each action twice: /{cpTrigger}/{actionTrigger}/multiplayer/… and /{actionTrigger}/multiplayer/….

beforeEach(function () {
    $this->c = Content::make();
    $this->room = Rooms::name(Rooms::ENTRY, $this->c->entry->id, 1);
    // Craft signs out a user who is not active on each control panel request.
    Users::activateUser($this->c->viewer);
});

/**
 * The URLs of the plugin's POST routes, in both forms. Read from the router: a new route is covered at once.
 *
 * @return list<string>
 */
function postUrls(): array
{
    $config = Cms::config();
    $urls = [];
    foreach (Route::getRoutes()->getRoutes() as $route) {
        if (in_array('POST', $route->methods(), true) && str_contains($route->uri(), '{actionTrigger}/multiplayer/')) {
            $urls[] = '/'.strtr($route->uri(), ['{cpTrigger}' => $config->cpTrigger, '{actionTrigger}' => $config->actionTrigger]);
        }
    }

    return $urls;
}

it('has both URL forms of every POST route', function () {
    $urls = postUrls();

    expect($urls)->toContain(actionUrl('relay/sync'), actionUrl('relay/sync', cp: false), actionUrl('cards/adopt'), actionUrl('auth', cp: false))
        ->and(count($urls) % 2)->toBe(0);
});

it('answers 401 to a guest on every POST route', function () {
    foreach (postUrls() as $url) {
        expect($this->postJson($url, ['room' => $this->room])->status())->toBe(401, $url);
    }
});

it('answers 403 to a user without the co-edit permission on every POST route', function () {
    $this->actingAs($this->c->viewer, Cms::config()->security->getAuthGuard());
    foreach (postUrls() as $url) {
        expect($this->postJson($url, ['room' => $this->room])->status())->toBe(403, $url);
    }
});

it('lets a co-editor in on both URL forms', function (bool $cp) {
    $this->actingAs($this->c->admin, Cms::config()->security->getAuthGuard());

    $this->postJson(actionUrl('relay/peek', $cp), ['room' => $this->room])->assertOk()->assertJson(['users' => []]);
})->with(['control panel' => true, 'site' => false]);

describe('auth', function () {
    beforeEach(function () {
        SigningBroadcaster::register();
        $this->actingAs($this->c->admin, Cms::config()->security->getAuthGuard());
    });

    it('gives an admin a signed answer for a room', function () {
        $channel = "presence-$this->room";
        $answer = $this->postJson(actionUrl('auth'), ['channel_name' => $channel, 'socket_id' => '123.456'])->assertOk()->json();
        $data = json_decode($answer['channel_data'], true);

        expect($answer['auth'])->toBe(SigningBroadcaster::KEY.':'.SigningBroadcaster::signature('123.456', $channel, $answer['channel_data']))
            ->and($data['user_id'])->toBe($this->c->admin->id)
            ->and($data['user_info']['id'])->toBe($this->c->admin->id);
    });

    it('answers 403', function (Closure $body) {
        $this->postJson(actionUrl('auth'), $body($this))->assertForbidden();
    })->with([
        'for a channel that is not a room' => [fn () => ['channel_name' => 'presence-other.1', 'socket_id' => '123.456']],
        'without socket_id' => [fn ($t) => ['channel_name' => "presence-$t->room"]],
    ]);

    it('answers 403 to the viewer', function () {
        $this->actingAs($this->c->viewer, Cms::config()->security->getAuthGuard());

        $this->postJson(actionUrl('auth'), ['channel_name' => "presence-$this->room", 'socket_id' => '123.456'])->assertForbidden();
    });

    it('answers 403 when the broadcaster is log', function () {
        config(['broadcasting.default' => 'log']);

        $this->postJson(actionUrl('auth'), ['channel_name' => "presence-$this->room", 'socket_id' => '123.456'])->assertForbidden();
    });
});

describe('cards/adopt', function () {
    it('answers 422', function (Closure $body) {
        $this->actingAs($this->c->admin, Cms::config()->security->getAuthGuard());

        $this->postJson(actionUrl('cards/adopt'), $body($this))->assertStatus(422);
    })->with([
        'for a presence- room' => [fn ($t) => ['room' => "presence-$t->room", 'ids' => [], 'ownerId' => $t->c->entry->id, 'fieldId' => $t->c->cards->id]],
        'for a draft room' => [fn ($t) => ['room' => Rooms::name(Rooms::DRAFT, $t->c->draft->draftId, 1), 'ids' => [], 'ownerId' => $t->c->draft->id, 'fieldId' => $t->c->cards->id]],
        'for ids that are not a list' => [fn ($t) => ['room' => $t->room, 'ids' => ['a' => 1], 'ownerId' => $t->c->entry->id, 'fieldId' => $t->c->cards->id]],
        'for too many ids' => [fn ($t) => ['room' => $t->room, 'ids' => range(1, CardLists::MAX_CARDS + 1), 'ownerId' => $t->c->entry->id, 'fieldId' => $t->c->cards->id]],
    ]);

    it('answers 403 to the viewer', function () {
        $this->actingAs($this->c->viewer, Cms::config()->security->getAuthGuard());

        $this->postJson(actionUrl('cards/adopt'), ['room' => $this->room, 'ids' => [], 'ownerId' => $this->c->entry->id, 'fieldId' => $this->c->cards->id])
            ->assertForbidden();
    });
});

it('answers 429 after the relay limit of a user', function () {
    $this->actingAs($this->c->admin, Cms::config()->security->getAuthGuard());
    useUpLimit('multiplayer-relay');

    $this->postJson(actionUrl('relay/peek'), ['room' => $this->room])->assertOk();
    $this->postJson(actionUrl('relay/peek'), ['room' => $this->room])->assertStatus(429);
    $this->postJson(actionUrl('relay/peek', cp: false), ['room' => $this->room])->assertStatus(429);
});
