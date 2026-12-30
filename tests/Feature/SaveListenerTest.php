<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Rooms\ActiveRooms;
use Anvildev\Multiplayer\Rooms\CardLists;
use Anvildev\Multiplayer\Rooms\Memberships;
use Anvildev\Multiplayer\Rooms\RoomMessages;
use Anvildev\Multiplayer\Rooms\Rooms;
use Anvildev\Multiplayer\Rooms\SaveListener;
use Anvildev\Multiplayer\Tests\Content;
use Anvildev\Multiplayer\Tests\RecordingRoomMessages;
use CraftCms\Cms\Asset\Elements\Asset;
use CraftCms\Cms\Cms;
use CraftCms\Cms\Database\Table;
use CraftCms\Cms\Element\Events\NestedElementsDuplicated;
use CraftCms\Cms\Entry\Elements\Entry;
use CraftCms\Cms\Http\Controllers\Assets\ImageEditorController;
use CraftCms\Cms\Http\Controllers\Elements\SaveElementController;
use CraftCms\Cms\Http\Controllers\Users\SaveUserController;
use CraftCms\Cms\Support\Facades\Drafts;
use CraftCms\Cms\Support\Facades\Elements;
use CraftCms\Cms\User\Elements\User;
use Illuminate\Cache\ArrayStore;
use Illuminate\Contracts\Debug\ExceptionHandler;
use Illuminate\Support\Defer\DeferredCallbackCollection;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\DB;

// The server messages after a save of an asset or a user account (SaveListener).

beforeEach(function () {
    $this->c = Content::make();
    $this->messages = RecordingRoomMessages::bind();
    // The rooms of these elements were open recently: only then does a save send messages.
    foreach ([$this->c->editor->id, $this->c->asset->id, $this->c->entry->id] as $root) {
        app(ActiveRooms::class)->mark($root);
    }
    // The admin saves, and is a member of each room: only a member's save sends `saved`.
    $this->rooms = [
        'user' => Rooms::name(Rooms::USER, $this->c->editor->id, 1),
        'asset' => Rooms::name(Rooms::ASSET, $this->c->asset->id, 1),
        'entry' => Rooms::name(Rooms::ENTRY, $this->c->entry->id, 1),
    ];
    foreach ($this->rooms as $room) {
        app(Memberships::class)->record($this->c->admin->id, $room);
    }
    actAs($this->c->admin);
});

/** Signs in a user for the next saves (null: no user, as in a console command or a queue job). */
function actAs(?User $user): void
{
    $guard = auth(Cms::config()->security->getAuthGuard());
    $user === null ? $guard->forgetUser() : $guard->setUser($user);
}

/** @return list<string> the types of the messages that a room got */
function typesIn(object $test, string $room): array
{
    return array_column(messagesIn($test, $room), 't');
}

/**
 * Saves an element as the request of a controller action does ($action null: no route, as in a queue
 * job), and returns the types of the messages that the rooms got.
 *
 * @return list<string>
 */
function typesAfterSave(object $test, $element, ?string $action, array $input = []): array
{
    $request = request();
    $request->merge($input);
    // Through the router, as Craft's routes: it names the controller action (getActionName()).
    $route = $action ? app('router')->post('actions/test/'.uniqid(), $action) : null;
    $request->setRouteResolver(fn () => $route);
    Elements::saveElement($element) || throw new RuntimeException('save: '.json_encode($element->errors()->toArray()));
    app(DeferredCallbackCollection::class)->invoke();

    // `outside` (a save by somebody who is not in the room) has its own tests: OutsideChangesTest.
    return array_values(array_filter(array_map(fn ($sent) => $sent[1]['t'], $test->messages->sent), fn (string $type) => $type !== 'outside'));
}

it('tells a user room about a save of the account form', function () {
    $user = $this->c->editor;
    request()->headers->set(SaveListener::ROOM_HEADER, $this->rooms['user']);
    $types = typesAfterSave($this, $user, SaveUserController::class, ['userId' => $user->id]);

    expect($types)->toBe(['saved'])
        ->and($this->messages->sent[0][0])->toBe(Rooms::name('user', $user->id, 1));
});

it('tells a user room nothing about another save of the user (a new photo, a queue job)', function () {
    $user = $this->c->editor;
    request()->headers->set(SaveListener::ROOM_HEADER, $this->rooms['user']);

    expect(typesAfterSave($this, $user, null))->toBe([])
        ->and(typesAfterSave($this, $user, SaveUserController::class, ['userId' => $this->c->admin2->id]))->toBe([]);
});

it('tells an asset room about a save of the asset form, and nothing about an image edit', function () {
    // A fresh copy: the content's asset still has the scenario of its upload.
    $asset = Asset::find()->id($this->c->asset->id)->one();
    request()->headers->set(SaveListener::ROOM_HEADER, $this->rooms['asset']);

    expect(typesAfterSave($this, $asset, ImageEditorController::class.'@save', ['elementId' => $asset->id]))->toBe([])
        ->and(typesAfterSave($this, $asset, SaveElementController::class.'@store', ['elementId' => $asset->id]))->toBe(['saved']);
});

it('sends nothing for an element that had no room recently, on any site', function () {
    Anvildev\Multiplayer\Multiplayer::cache()->flush();
    $entry = CraftCms\Cms\Entry\Elements\Entry::find()->id($this->c->entry->id)->status(null)->one();
    $entry->setFieldValue('subtitle', 'No room');

    expect(typesAfterSave($this, $entry, SaveElementController::class.'@store', ['elementId' => $entry->id]))->toBe([]);
});

/** Applies a new provisional draft of the live entry, made by $creator, with a changed subtitle. */
function applyProvisional(Content $c, User $creator, string $subtitle = 'From the draft'): void
{
    $draft = Drafts::createDraft($c->entry, $creator->id, provisional: true);
    $draft->setFieldValue('subtitle', $subtitle);
    Elements::saveElement($draft) || throw new RuntimeException('draft');
    Drafts::applyDraft($draft);
}

it('sends `outside` and no `saved` when a member saves the live entry without their provisional draft', function () {
    // A slideout on another page, or the API: the save does not store the room's state.
    $entry = Entry::find()->id($this->c->entry->id)->status(null)->one();
    $entry->setFieldValue('subtitle', 'Not from the room');
    typesAfterSave($this, $entry, SaveElementController::class.'@store', ['elementId' => $entry->id]);

    expect(typesIn($this, $this->rooms['entry']))->toBe(['outside']);
});

it('sends `outside` and no `saved` to the live entry room when a member of it applies a shared draft', function () {
    $draft = Entry::find()->draftId($this->c->draft->draftId)->status(null)->one();
    $draft->setFieldValue('subtitle', 'From the shared draft');
    Elements::saveElement($draft);
    Drafts::applyDraft($draft);

    $sent = messagesIn($this, $this->rooms['entry']);
    expect(array_column($sent, 't'))->toBe(['outside'])
        ->and($sent[0]['paths'])->toContain(['fields', 'subtitle']);
});

it("sends `outside` and no `saved` when a member applies another user's provisional draft", function () {
    applyProvisional($this->c, $this->c->admin2);

    expect(typesIn($this, $this->rooms['entry']))->toBe(['outside']);
});

it('sends `outside` and no `saved` when a past member saves: no page of theirs is in the room', function (int $minutes, string $type) {
    // The last join or heartbeat of the admin's page was $minutes ago. A page in the room sends its
    // heartbeat every 30 minutes.
    $this->travel($minutes)->minutes();
    // Another member keeps the room active.
    app(Memberships::class)->record($this->c->admin2->id, $this->rooms['entry']);

    // The request has the room's header: the header alone does not make a member.
    request()->headers->set(SaveListener::ROOM_HEADER, $this->rooms['entry']);
    applyProvisional($this->c, $this->c->admin);

    expect(typesIn($this, $this->rooms['entry']))->toBe([$type]);
})->with([
    'a page in the room' => [44, 'saved'],
    'a past member' => [46, 'outside'],
]);

it('sends `outside` and no `saved` when a past member saves an asset from its form', function () {
    $this->travel(46)->minutes();
    request()->headers->set(SaveListener::ROOM_HEADER, $this->rooms['asset']);
    $asset = Asset::find()->id($this->c->asset->id)->one();
    $asset->title = 'Alone';

    typesAfterSave($this, $asset, SaveElementController::class.'@store', ['elementId' => $asset->id]);

    expect(typesIn($this, $this->rooms['asset']))->toBe(['outside']);
});

it('sends the message also when the response of the save fails', function (?User $user, string $type) {
    actAs($user);
    request()->headers->set(SaveListener::ROOM_HEADER, $this->rooms['entry']);
    $console = fn (?bool $value) => (fn () => $this->isRunningInConsole = $value)->call(app());
    $console(false);
    try {
        $user === null
            ? Elements::saveElement(tap(Entry::find()->id($this->c->entry->id)->status(null)->one(), fn (Entry $entry) => $entry->setFieldValue('subtitle', 'Stored')))
            : applyProvisional($this->c, $user);
        // A response of 400 or more runs only the deferred callbacks with `always`.
        app(DeferredCallbackCollection::class)->invokeWhen(fn ($callback) => $callback->always);
    } finally {
        $console(null);
    }

    expect(array_map(fn ($sent) => $sent[1]['t'], $this->messages->sent))->toBe([$type]);
})->with([
    '`saved`' => [fn () => $this->c->admin, 'saved'],
    '`outside`' => [null, 'outside'],
]);

it('saves, and sends nothing, when the cache store of the rooms fails', function () {
    $failing = Cache::repository(new class extends ArrayStore
    {
        public function get($key)
        {
            throw new RuntimeException('read failed');
        }
    });
    app()->instance(ActiveRooms::class, new ActiveRooms($failing));
    app()->instance(Memberships::class, new Memberships($failing));
    app()->forgetScopedInstances();
    $reported = [];
    $handler = Mockery::mock(ExceptionHandler::class)->shouldIgnoreMissing();
    $handler->shouldReceive('report')->andReturnUsing(function (Throwable $e) use (&$reported) {
        $reported[] = $e->getMessage();
    });
    app()->instance(ExceptionHandler::class, $handler);

    applyProvisional($this->c, $this->c->admin);
    $draft = Entry::find()->draftId($this->c->draft->draftId)->status(null)->one();
    Drafts::applyDraft($draft);
    app(DeferredCallbackCollection::class)->invoke();

    expect($this->messages->sent)->toBe([])
        ->and(Entry::find()->id($this->c->entry->id)->status(null)->one()->getFieldValue('subtitle'))->toBe('From the draft')
        ->and(array_unique($reported))->toBe(['read failed']);
});

it('sends `outside` and no `saved` for a console save of a live entry', function () {
    actAs(null);
    $entry = Entry::find()->id($this->c->entry->id)->status(null)->one();
    $entry->setFieldValue('subtitle', 'From the console');
    typesAfterSave($this, $entry, null);

    expect(typesIn($this, $this->rooms['entry']))->toBe(['outside']);
});

it('sends `outside` and no `saved` for a save of a live entry by a user who is not in the room', function () {
    actAs($this->c->admin2);
    $entry = Entry::find()->id($this->c->entry->id)->status(null)->one();
    $entry->setFieldValue('subtitle', 'From admin2');
    typesAfterSave($this, $entry, SaveElementController::class.'@store', ['elementId' => $entry->id]);

    expect(typesIn($this, $this->rooms['entry']))->toBe(['outside']);
});

it('sends `saved` when a member saves the live entry with their provisional draft', function () {
    request()->headers->set(SaveListener::ROOM_HEADER, $this->rooms['entry']);
    applyProvisional($this->c, $this->c->admin);

    expect(typesIn($this, $this->rooms['entry']))->toBe(['saved']);
});

// The page in the room names its room in its own save request (the header X-Multiplayer-Room). A
// slideout on another page sends the same save without the header.

it('sends `outside` and no `saved` when a member with a page in the room saves the live entry from another place: the request does not name the room', function (?string $header) {
    if ($header !== null) {
        request()->headers->set(SaveListener::ROOM_HEADER, str_replace('{id}', (string) $this->c->entry->id, $header));
    }
    applyProvisional($this->c, $this->c->admin);

    $sent = messagesIn($this, $this->rooms['entry']);
    expect(array_column($sent, 't'))->toBe(['outside'])
        ->and($sent[0]['paths'])->toContain(['fields', 'subtitle'])
        ->and($sent[0]['by']['id'])->toBe($this->c->admin->id);
})->with([
    'no header (a slideout, the API)' => [null],
    'the header of another room' => ['multiplayer.entry.999999.1'],
    'the header of the room on another site' => ['multiplayer.entry.{id}.2'],
    'the header of another kind of room' => ['multiplayer.draft.{id}.1'],
]);

it('sends `outside` and no `saved` for a form save of an asset or a user that does not name the room', function (?string $header) {
    if ($header !== null) {
        request()->headers->set(SaveListener::ROOM_HEADER, $header);
    }
    $user = $this->c->editor;
    $user->fullName = 'From a slideout';
    $asset = Asset::find()->id($this->c->asset->id)->one();
    $asset->title = 'From a slideout';

    expect(typesAfterSave($this, $user, SaveUserController::class, ['userId' => $user->id]))->toBe([])
        ->and(typesAfterSave($this, $asset, SaveElementController::class.'@store', ['elementId' => $asset->id]))->toBe([])
        ->and(typesIn($this, $this->rooms['user']))->toBe(['outside'])
        ->and(typesIn($this, $this->rooms['asset']))->toBe(['outside']);
})->with([
    'no header' => [null],
    'the header of another room' => ['multiplayer.entry.999999.1'],
]);

it('gives a user who is not in the room nothing for the header: the save is an outside change', function () {
    actAs($this->c->admin2);
    request()->headers->set(SaveListener::ROOM_HEADER, $this->rooms['entry']);
    applyProvisional($this->c, $this->c->admin2);

    expect(typesIn($this, $this->rooms['entry']))->toBe(['outside']);
});

it('sends no `saved` to the live entry room when a user who is not in it applies a shared draft', function () {
    actAs($this->c->admin2);
    $draft = Entry::find()->draftId($this->c->draft->draftId)->status(null)->one();
    $draft->setFieldValue('subtitle', 'From the shared draft');
    Elements::saveElement($draft);
    Drafts::applyDraft($draft);
    app(DeferredCallbackCollection::class)->invoke();

    expect(typesIn($this, $this->rooms['entry']))->not->toContain('saved');
});

it('sends no `saved` for a form save of an asset or a user by somebody who is not in the room', function () {
    actAs($this->c->admin2);
    $user = $this->c->editor;
    $asset = Asset::find()->id($this->c->asset->id)->one();

    expect(typesAfterSave($this, $user, SaveUserController::class, ['userId' => $user->id]))->toBe([])
        ->and(typesAfterSave($this, $asset, SaveElementController::class.'@store', ['elementId' => $asset->id]))->toBe([]);
});

it("keeps a member's unsaved card after an outside save of the live entry", function () {
    // The member admin2 added a card in their provisional draft. Their page rebases its card list on each
    // `saved` (cp.js), and a rebase removes the cards that the saved entry does not have.
    app(Memberships::class)->record($this->c->admin2->id, $this->rooms['entry']);
    $draft = Drafts::createDraft($this->c->entry, $this->c->admin2->id, provisional: true);
    $card = $this->c->addCard($draft, null, 'Unsaved card of admin2');

    actAs(null);
    $entry = Entry::find()->id($this->c->entry->id)->status(null)->one();
    $entry->setFieldValue('subtitle', 'From the console');
    typesAfterSave($this, $entry, null);
    if (in_array('saved', typesIn($this, $this->rooms['entry']), true)) {
        app(CardLists::class)->rebase($this->c->admin2, $this->c->entry->id, 1, $draft->id, $this->c->cards->id);
    }

    expect((int) DB::table(Table::ENTRIES)->where('id', $card->id)->value('primaryOwnerId'))->toBe($draft->id)
        ->and(Entry::find()->id($card->id)->siteId(1)->status(null)->exists())->toBeTrue();
});

it('sends one `saved` when a member saves the live entry twice in one scope', function () {
    request()->headers->set(SaveListener::ROOM_HEADER, $this->rooms['entry']);
    applyProvisional($this->c, $this->c->admin, 'First');
    applyProvisional($this->c, $this->c->admin, 'Second');

    expect(typesIn($this, $this->rooms['entry']))->toBe(['saved']);
});

/** The `saved` messages of the live entry room. */
function savedMessages(object $test): array
{
    return array_values(array_filter(messagesIn($test, $test->rooms['entry']), fn (array $message) => $message['t'] === 'saved'));
}

it('sends the cards that a save replaced in `saved`: old ID => new ID for each card field', function () {
    request()->headers->set(SaveListener::ROOM_HEADER, $this->rooms['entry']);
    $draft = Drafts::createDraft($this->c->entry, $this->c->admin->id, provisional: true);
    $card = $this->c->addCard($draft, null, 'New card');
    Drafts::applyDraft($draft);
    app(DeferredCallbackCollection::class)->invoke();

    [$new] = array_values(array_diff(cardRows($this->c->entry->id, $this->c->cards->id), $this->c->cardIds));
    [$message] = savedMessages($this);

    // The cards that kept their ID are not in the list: a rebase keeps them anyway.
    expect($message['cards'])->toBe([$this->c->cards->id => [$card->id => $new]]);
});

it('sends the new IDs of very many CKEditor nested entries in more than one `saved` message: each fits in an event', function () {
    $draft = Drafts::createDraft($this->c->entry, $this->c->admin->id, provisional: true);
    $card = $this->c->addCard($draft, null, 'New card');
    request()->headers->set(SaveListener::ROOM_HEADER, $this->rooms['entry']);
    // A save that gives 2000 nested entries of CKEditor fields a new ID.
    $big = [];
    for ($id = 1_000_000; $id < 1_002_000; $id++) {
        $big[$id] = $id + 5_000_000;
    }
    (fn () => $this->entryIds[$draft->getCanonicalId()] = $big)->call(app(Anvildev\Multiplayer\Rooms\SaveListener::class));
    Drafts::applyDraft($draft);
    app(DeferredCallbackCollection::class)->invoke();

    $messages = savedMessages($this);
    expect(count($messages))->toBeGreaterThan(1);
    foreach ($messages as $message) {
        expect(strlen((string) json_encode($message)))->toBeLessThanOrEqual(RoomMessages::EVENT_BYTES);
    }
    // The first message is the save: the user, the replaced cards and the first IDs.
    expect($messages[0])->not->toHaveKey('part')
        ->and($messages[0]['by']['id'])->toBe($this->c->admin->id)
        ->and(array_keys($messages[0]['cards'][$this->c->cards->id]))->toBe([$card->id]);
    // Each later message is a part: only IDs, with the user who saved.
    foreach (array_slice($messages, 1) as $index => $part) {
        expect(array_keys($part))->toEqualCanonicalizing(['t', 'part', 'by', 'ids'])
            ->and($part['part'])->toBe($index + 1);
    }
    // All IDs, each one time.
    expect(array_replace(...array_column($messages, 'ids')))->toBe($big)
        ->and(array_sum(array_map(count(...), array_column($messages, 'ids'))))->toBe(count($big));
});

it('sends no list for a card field when it would make the message too large for the broadcaster', function () {
    $draft = Drafts::createDraft($this->c->entry, $this->c->admin->id, provisional: true);
    $this->c->addCard($draft, null, 'New card');
    request()->headers->set(SaveListener::ROOM_HEADER, $this->rooms['entry']);
    // A save with a very long card list: the same scope gets a map with 2000 cards.
    $manager = (fn () => $this->entryManager())->call($this->c->cards);
    $big = [];
    for ($id = 1_000_000; $id < 1_002_000; $id++) {
        $big[$id] = $id + 5_000_000;
    }
    event(new NestedElementsDuplicated(manager: $manager, source: $draft, target: $this->c->entry, newElementIds: $big));
    Drafts::applyDraft($draft);
    app(DeferredCallbackCollection::class)->invoke();

    [$message] = savedMessages($this);
    expect($message)->not->toHaveKey('cards')
        ->and(strlen((string) json_encode($message)))->toBeLessThan(10_000);
});
