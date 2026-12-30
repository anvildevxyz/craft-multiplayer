<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Http\KeepController;
use Anvildev\Multiplayer\Http\RelayController;
use Anvildev\Multiplayer\Multiplayer;
use Anvildev\Multiplayer\Rooms\Rooms;
use Anvildev\Multiplayer\Settings;
use Anvildev\Multiplayer\Tests\TestCase;
use CraftCms\Cms\Cms;
use CraftCms\Cms\Database\Table;
use CraftCms\Cms\User\Conditions\AdminConditionRule;
use CraftCms\Cms\User\Conditions\UserCondition;
use CraftCms\Cms\User\Elements\User;
use Illuminate\Cache\ArrayStore;
use Illuminate\Cache\RateLimiter as Limiter;
use Illuminate\Contracts\Cache\Store;
use Illuminate\Http\Request;
use Illuminate\Support\Defer\DeferredCallbackCollection;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\RateLimiter;
use Symfony\Component\HttpKernel\Exception\HttpException;

uses(TestCase::class)->in('Feature');

// Helpers that more than one test file uses. Each test file must also run alone.

/** A field layout condition that only admins match. */
const ADMINS_ONLY = ['class' => UserCondition::class, 'conditionRules' => [['class' => AdminConditionRule::class, 'value' => true]]];

/**
 * Uses up all but one request of the signed-in user's limit (a named rate limiter), with the key that
 * Laravel's throttle middleware uses.
 */
function useUpLimit(string $limiter): void
{
    $limit = RateLimiter::limiter($limiter)(request());
    $key = md5($limiter.$limit->key);
    for ($i = 1; $i < $limit->maxAttempts; $i++) {
        app(Limiter::class)->hit($key, $limit->decaySeconds);
    }
}

/** Calls a relay action as $user, with a JSON body, as the browser calls it. Returns the JSON answer. */
function relayCall(User $user, string $action, array $body): array
{
    auth(Cms::config()->security->getAuthGuard())->setUser($user);
    $request = Request::create('/', 'POST', server: ['CONTENT_TYPE' => 'application/json'], content: json_encode($body));
    $controller = app(RelayController::class);
    $response = $action === 'leave' ? $controller->leave($request) : $controller->$action($request, new Rooms);
    // A refusal with a body (RoomRequest::refused()) fails as an abort() does.
    if ($response->getStatusCode() >= 400) {
        throw new HttpException($response->getStatusCode(), (string) $response->getContent());
    }

    return json_decode($response->getContent(), true);
}

/** The HTTP status of a relay call (200 when the controller does not refuse it). */
function relayRefusal(User $user, string $action, array $body): int
{
    try {
        relayCall($user, $action, $body);
    } catch (HttpException $e) {
        return $e->getStatusCode();
    }

    return 200;
}

/**
 * Calls rooms/keep as $user, and returns the status and the JSON answer (null for an error).
 *
 * @return array{int, ?array<string, mixed>}
 */
function keepAnswer(User $user, string $room, array $input = []): array
{
    auth(Cms::config()->security->getAuthGuard())->setUser($user);
    try {
        $response = app()->call([app(KeepController::class), '__invoke'], ['request' => Request::create('/', 'POST', ['room' => $room] + $input)]);

        return [$response->getStatusCode(), json_decode($response->getContent(), true)];
    } catch (HttpException $e) {
        return [$e->getStatusCode(), null];
    }
}

/** The owner's cards in order, without cards in the trash (Craft keeps their ownership rows). */
function cardRows(int $owner, int $fieldId): array
{
    return DB::table(Table::ELEMENTS_OWNERS.' as eo')
        ->join(Table::ENTRIES.' as e', 'e.id', '=', 'eo.elementId')
        ->join(Table::ELEMENTS.' as c', 'c.id', '=', 'eo.elementId')
        ->whereNull('c.dateDeleted')
        ->where('eo.ownerId', $owner)->where('e.fieldId', $fieldId)
        ->orderBy('eo.sortOrder')->pluck('eo.elementId')->map(fn ($id) => (int) $id)->all();
}

/** @return list<array<string, mixed>> the messages that a room got (RecordingRoomMessages in `$test->messages`), after the deferred callbacks */
function messagesIn(object $test, string $room): array
{
    app(DeferredCallbackCollection::class)->invoke();

    return array_values(array_map(fn ($sent) => $sent[1], array_filter($test->messages->sent, fn ($sent) => $sent[0] === $room)));
}

/** A cache store without locks (an ArrayStore inside): Laravel's own stores all have them. */
function storeWithoutLocks(): Store
{
    return new class(new ArrayStore) implements Store
    {
        public function __construct(private ArrayStore $inner) {}

        public function get($key) { return $this->inner->get($key); }

        public function many(array $keys) { return $this->inner->many($keys); }

        public function put($key, $value, $seconds) { return $this->inner->put($key, $value, $seconds); }

        public function putMany(array $values, $seconds) { return $this->inner->putMany($values, $seconds); }

        public function increment($key, $value = 1) { return $this->inner->increment($key, $value); }

        public function decrement($key, $value = 1) { return $this->inner->decrement($key, $value); }

        public function forever($key, $value) { return $this->inner->forever($key, $value); }

        public function touch($key, $seconds) { return $this->inner->touch($key, $seconds); }

        public function forget($key) { return $this->inner->forget($key); }

        public function flush() { return $this->inner->flush(); }

        public function getPrefix() { return ''; }
    };
}

/** Sets the app's broadcast connection: null is the `log` broadcaster (no Pusher protocol). */
function useBroadcaster(?array $connection): void
{
    config($connection === null
        ? ['broadcasting.default' => 'log', 'broadcasting.connections.log' => ['driver' => 'log']]
        : ['broadcasting.default' => 'test', 'broadcasting.connections.test' => $connection]);
}

/** The URL of a plugin action: on the control panel's action trigger, or on the site's ($cp false). */
function actionUrl(string $action, bool $cp = true): string
{
    $config = Cms::config();

    return ($cp ? "/$config->cpTrigger" : '')."/$config->actionTrigger/multiplayer/$action";
}

/** Loads the settings again with these overrides from config/craft/multiplayer.php, as a new Octane request does. */
function settingsWith(array $overrides): Settings
{
    config(['craft.multiplayer' => $overrides]);
    // What the plugin's listener of Octane's RequestReceived does.
    (fn () => $this->settingsStale = true)->call(Multiplayer::getInstance());

    return Multiplayer::settings();
}
