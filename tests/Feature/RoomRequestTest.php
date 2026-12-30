<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Http\CardsController;
use Anvildev\Multiplayer\Http\Middleware\CoEditor;
use Anvildev\Multiplayer\Http\RoomRequest;
use Anvildev\Multiplayer\Rooms\CardLists;
use Anvildev\Multiplayer\Rooms\Rooms;
use Anvildev\Multiplayer\Tests\Content;
use CraftCms\Cms\Cms;
use CraftCms\Cms\User\Elements\User;
use Illuminate\Cache\Events\KeyWritten;
use Illuminate\Http\Request;
use Illuminate\Http\Response;
use Illuminate\Support\Facades\Event;
use Symfony\Component\HttpKernel\Exception\HttpException;

// The first checks of the room actions: the signed-in user and the room name.

beforeEach(function () {
    $this->c = Content::make();
    $this->room = Rooms::name('entry', $this->c->entry->id, 1);
});

/** The HTTP status of a callback that can abort. */
function statusOf(callable $fn): int
{
    try {
        $fn();

        return 200;
    } catch (HttpException $e) {
        return $e->getStatusCode();
    }
}

it('gives the room and its parts, and 422 for a name that is not a room', function () {
    $room = fn (mixed $name) => RoomRequest::room(Request::create('/', 'POST', ['room' => $name]));

    expect($room($this->room))->toBe([$this->room, 'entry', $this->c->entry->id, 1])
        ->and(statusOf(fn () => $room("presence-{$this->room}")))->toBe(422)
        ->and(statusOf(fn () => $room('multiplayer.nope.1.1')))->toBe(422)
        ->and(statusOf(fn () => $room(['x'])))->toBe(422)
        ->and(statusOf(fn () => $room(null)))->toBe(422);
});

it('gives 401 without a signed-in user', function () {
    expect(statusOf(fn () => RoomRequest::user()))->toBe(401);

    auth(Cms::config()->security->getAuthGuard())->setUser($this->c->admin);
    expect(RoomRequest::user()->getCraftUserId())->toBe($this->c->admin->id);
});

it('answers 401 without a user and 403 without the co-edit permission (CoEditor)', function () {
    $pass = fn () => (new CoEditor)->handle(Request::create('/', 'POST'), fn () => new Response('ok'));
    expect(statusOf($pass))->toBe(401);

    $this->c->setEditorCoEdit(false);
    auth(Cms::config()->security->getAuthGuard())->setUser($this->c->editor);
    expect(statusOf($pass))->toBe(403);

    $this->c->setEditorCoEdit(true);
    auth(Cms::config()->security->getAuthGuard())->setUser(User::find()->id($this->c->editor->id)->one());
    expect(statusOf($pass))->toBe(200);
});

it('records no join for a card request', function () {
    auth(Cms::config()->security->getAuthGuard())->setUser($this->c->admin);
    $written = [];
    Event::listen(KeyWritten::class, function (KeyWritten $event) use (&$written): void {
        $written[] = $event->key;
    });

    $request = Request::create('/', 'POST', server: ['CONTENT_TYPE' => 'application/json'], content: json_encode([
        'room' => $this->room,
        'ownerId' => $this->c->entry->id,
        'fieldId' => $this->c->cards->id,
        'ids' => $this->c->cardIds,
    ]));
    app(CardsController::class)->adopt($request, new Rooms, app(CardLists::class));

    expect(array_filter($written, fn (string $key) => preg_match('/multiplayer:(active|member-rooms|revoked):/', $key)))->toBe([]);
});
