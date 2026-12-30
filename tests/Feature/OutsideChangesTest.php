<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Http\StoredController;
use Anvildev\Multiplayer\Rooms\ActiveRooms;
use Anvildev\Multiplayer\Rooms\Memberships;
use Anvildev\Multiplayer\Rooms\Rooms;
use Anvildev\Multiplayer\Rooms\SaveListener;
use Anvildev\Multiplayer\Tests\Content;
use Anvildev\Multiplayer\Tests\RecordingRoomMessages;
use CraftCms\Cms\Cms;
use CraftCms\Cms\Entry\Elements\Entry;
use CraftCms\Cms\FieldLayout\FieldLayoutCompiler;
use CraftCms\Cms\Support\Facades\Drafts;
use CraftCms\Cms\Support\Facades\Elements;
use CraftCms\Cms\Ui\UiResolver;
use CraftCms\Cms\User\Elements\User;
use CraftCms\Cms\Asset\Elements\Asset;
use Illuminate\Cache\Events\RetrievingKey;
use Illuminate\Http\Request;
use Illuminate\Support\Defer\DeferredCallbackCollection;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Event;

// Changes from outside a co-editing room: SaveListener::changedOutside() and rooms/stored.

beforeEach(function () {
    $this->c = Content::make();
    $this->messages = RecordingRoomMessages::bind();
    $this->liveRoom = Rooms::name('entry', $this->c->entry->id, 1);
    $this->draftRoom = Rooms::name('draft', $this->c->draft->draftId, 1);
});

/** Saves a fresh copy of an element with a new subtitle, as $user (null: the console), and returns the `outside` messages. */
function outsideAfterSave(object $test, Entry $element, ?User $user, string $subtitle = 'Changed'): array
{
    $guard = auth(Cms::config()->security->getAuthGuard());
    $user === null ? $guard->forgetUser() : $guard->setUser($user);
    $fresh = $element->getIsDraft()
        ? Entry::find()->draftId($element->draftId)->status(null)->one()
        : Entry::find()->id($element->id)->status(null)->one();
    $fresh->setFieldValue('subtitle', $subtitle);
    Elements::saveElement($fresh) || throw new RuntimeException('save: '.json_encode($fresh->errors()->toArray()));

    return array_values(array_filter($test->messages->sent, fn (array $sent) => $sent[1]['t'] === 'outside'));
}

it('tells nothing when the element had no room', function () {
    expect(outsideAfterSave($this, $this->c->entry, null))->toBe([]);
});

it('tells a live entry room about a console save, with the changed paths', function () {
    app(ActiveRooms::class)->mark($this->c->entry->id);
    $sent = outsideAfterSave($this, $this->c->entry, null);

    expect($sent)->toHaveCount(1)
        ->and($sent[0][0])->toBe($this->liveRoom)
        ->and($sent[0][1]['paths'])->toBe([['fields', 'subtitle']])
        ->and($sent[0][1])->not->toHaveKey('by');
});

it('tells a live entry room about a save by a user who is not in the room, with their name', function () {
    app(ActiveRooms::class)->mark($this->c->entry->id);
    $sent = outsideAfterSave($this, $this->c->entry, $this->c->editor);

    expect($sent)->toHaveCount(1)
        ->and($sent[0][1]['by']['id'])->toBe($this->c->editor->id);
});

it('tells nothing about "Save" by a member of the room: the member applies their own provisional draft', function () {
    app(ActiveRooms::class)->mark($this->c->entry->id);
    app(Memberships::class)->record($this->c->admin->id, $this->liveRoom);
    auth(Cms::config()->security->getAuthGuard())->setUser($this->c->admin);
    $draft = Drafts::createDraft($this->c->entry, $this->c->admin->id, provisional: true);
    $draft->setFieldValue('subtitle', 'From the room');
    Elements::saveElement($draft);
    request()->headers->set(SaveListener::ROOM_HEADER, $this->liveRoom);
    Drafts::applyDraft($draft);

    expect(array_column(messagesIn($this, $this->liveRoom), 't'))->toBe(['saved']);
});

it('tells a shared draft room about a save of the draft by a user who is not in it', function () {
    app(ActiveRooms::class)->mark($this->c->entry->id);
    app(Memberships::class)->record($this->c->admin->id, $this->draftRoom);

    expect(outsideAfterSave($this, $this->c->draft, $this->c->admin))->toBe([]);

    $sent = outsideAfterSave($this, $this->c->draft, $this->c->editor, 'From the editor');
    expect($sent)->toHaveCount(1)
        ->and($sent[0][0])->toBe($this->draftRoom)
        ->and($sent[0][1]['paths'])->toBe([['fields', 'subtitle']]);
});

it('reads no membership for a save of an element without a room', function () {
    $keys = [];
    Event::listen(RetrievingKey::class, function (RetrievingKey $event) use (&$keys) {
        $keys[] = $event->key;
    });

    expect(outsideAfterSave($this, $this->c->entry, $this->c->editor))->toBe([])
        ->and($keys)->toContain("multiplayer:active:{$this->c->entry->id}")
        ->and(array_filter($keys, fn (string $key) => str_starts_with($key, 'multiplayer:member-rooms:')))->toBe([]);
});

it('tells the room about each outside save of a console command, with its paths', function () {
    app(ActiveRooms::class)->mark($this->c->entry->id);
    outsideAfterSave($this, $this->c->entry, null);
    $fresh = Entry::find()->id($this->c->entry->id)->status(null)->one();
    $fresh->title = 'A new title';
    Elements::saveElement($fresh);

    $sent = array_values(array_filter($this->messages->sent, fn (array $sent) => $sent[1]['t'] === 'outside'));
    expect(array_map(fn (array $sent) => $sent[1]['paths'], $sent))->toBe([[['fields', 'subtitle']], [['title']]]);
});

it('tells the room about a save after a save that rolled back', function () {
    app(ActiveRooms::class)->mark($this->c->entry->id);
    try {
        DB::transaction(function () {
            outsideAfterSave($this, $this->c->entry, null, 'Rolled back');
            throw new RuntimeException('roll back');
        });
    } catch (RuntimeException) {
    }
    expect($this->messages->sent)->toBe([]);

    $sent = outsideAfterSave($this, $this->c->entry, null, 'Committed');
    expect($sent)->toHaveCount(1)
        ->and($sent[0][1]['paths'])->toBe([['fields', 'subtitle']]);
});

it('tells the room once after a web request, with the paths of all its outside saves', function () {
    app(ActiveRooms::class)->mark($this->c->entry->id);
    $console = fn (?bool $value) => (fn () => $this->isRunningInConsole = $value)->call(app());
    $console(false);
    try {
        outsideAfterSave($this, $this->c->entry, $this->c->editor);
        $fresh = Entry::find()->id($this->c->entry->id)->status(null)->one();
        $fresh->title = 'A new title';
        Elements::saveElement($fresh);
        expect($this->messages->sent)->toBe([]);
        app(DeferredCallbackCollection::class)->invoke();
    } finally {
        $console(null);
    }

    expect($this->messages->sent)->toHaveCount(1)
        ->and($this->messages->sent[0][1]['paths'])->toBe([['fields', 'subtitle'], ['title']]);
});

it('tells nothing about a resave (Craft marks every field of it as changed)', function () {
    app(ActiveRooms::class)->mark($this->c->entry->id);
    $fresh = Entry::find()->id($this->c->entry->id)->status(null)->one();
    $fresh->resaving = true;
    Elements::saveElement($fresh);

    expect(array_filter($this->messages->sent, fn (array $sent) => $sent[1]['t'] === 'outside'))->toBe([]);
});

it('gives the stored values of the requested paths, as the edit form has them', function () {
    $entry = Entry::find()->id($this->c->entry->id)->status(null)->one();
    $entry->setFieldValue('subtitle', 'Stored subtitle');
    Elements::saveElement($entry);

    auth(Cms::config()->security->getAuthGuard())->setUser($this->c->admin);
    $request = Request::create('/', 'POST', server: ['CONTENT_TYPE' => 'application/json'], content: json_encode([
        'room' => $this->liveRoom,
        'paths' => [['fields', 'subtitle'], ['title'], ['fields', 'nope']],
    ]));
    $values = json_decode(app(StoredController::class)($request, new Rooms, app(FieldLayoutCompiler::class), app(UiResolver::class))->getContent(), true)['values'];

    expect($values)->toBe([
        ['path' => ['fields', 'subtitle'], 'value' => 'Stored subtitle'],
        ['path' => ['title'], 'value' => $entry->title],
    ]);
});

it('refuses the stored values to a user who may not join the room', function () {
    auth(Cms::config()->security->getAuthGuard())->setUser($this->c->viewer);
    $request = Request::create('/', 'POST', server: ['CONTENT_TYPE' => 'application/json'], content: json_encode(['room' => $this->liveRoom, 'paths' => [['title']]]));
    app(StoredController::class)($request, new Rooms, app(FieldLayoutCompiler::class), app(UiResolver::class));
})->throws(Symfony\Component\HttpKernel\Exception\HttpException::class);

/** Saves the element as the console does, and returns the paths of the `outside` message of its room. */
function outsidePaths(object $test, $element): array
{
    auth(Cms::config()->security->getAuthGuard())->forgetUser();
    app(ActiveRooms::class)->mark((int) $element->id);
    Elements::saveElement($element) || throw new RuntimeException('save: '.json_encode($element->errors()->toArray()));
    $sent = array_values(array_filter($test->messages->sent, fn (array $sent) => $sent[1]['t'] === 'outside'));
    $test->messages->sent = [];
    expect($sent)->toHaveCount(1);

    return $sent[0][1]['paths'];
}

it('names the native fields of an entry that an outside save changed: slug, dates, authors, status', function () {
    $entry = Entry::find()->id($this->c->entry->id)->status(null)->one();
    $entry->slug = 'new-slug';
    $entry->postDate = new DateTime('2020-01-01');
    $entry->expiryDate = new DateTime('2030-01-01');
    $entry->setAuthorIds([$this->c->editor->id]);
    $entry->enabled = false;

    expect(outsidePaths($this, $entry))->toEqualCanonicalizing([['slug'], ['postDate'], ['expiryDate'], ['authorIds'], ['enabled']]);

    // The stored values of these paths: the sidebar of the edit form has them.
    $stored = collect(storedValues($this->liveRoom, [['slug'], ['postDate'], ['expiryDate'], ['authorIds'], ['enabled'], ['enabledForSite', '1']]))->pluck('value', 'path.0');
    expect($stored->keys()->all())->toBe(['slug', 'postDate', 'expiryDate', 'authorIds', 'enabled'])
        ->and($stored['slug'])->toBe('new-slug')
        ->and($stored['postDate']['date'])->toBe('2020-01-01')
        ->and($stored['expiryDate']['date'])->toBe('2030-01-01')
        ->and($stored['authorIds'])->toBe([$this->c->editor->id])
        ->and($stored['enabled'])->toBeFalse();
});

it('names the native fields of a user account that an outside save changed', function () {
    $user = User::find()->id($this->c->editor->id)->status(null)->one();
    $user->email = 'new@example.com';
    $user->username = 'neweditor';
    $user->fullName = 'New Name';

    // Not firstName and lastName: the form has the full name.
    expect(outsidePaths($this, $user))->toEqualCanonicalizing([['username'], ['fullName'], ['email']]);
    expect(collect(storedValues(Rooms::name('user', $user->id, 1), [['username'], ['fullName'], ['email']]))->pluck('value', 'path.0')->all())
        ->toBe(['username' => 'neweditor', 'fullName' => 'New Name', 'email' => 'new@example.com']);
});

it('names the alt text of an asset that an outside save changed: Craft does not report it', function () {
    $asset = Asset::find()->id($this->c->asset->id)->one();
    $asset->alt = 'New alt text';
    expect(outsidePaths($this, $asset))->toBe([['alt']]);

    // The same alt text again: not changed.
    $asset = Asset::find()->id($this->c->asset->id)->one();
    $asset->title = 'New title';
    $asset->alt = 'New alt text';
    expect(outsidePaths($this, $asset))->toBe([['title']]);
});

/** The answer of rooms/stored for these paths, as the admin. */
function storedValues(string $room, array $paths): array
{
    auth(Cms::config()->security->getAuthGuard())->setUser(User::find()->admin()->one());
    $request = Request::create('/', 'POST', server: ['CONTENT_TYPE' => 'application/json'], content: json_encode(['room' => $room, 'paths' => $paths]));
    $response = app(StoredController::class)($request, new Rooms, app(FieldLayoutCompiler::class), app(UiResolver::class));
    expect($response->getStatusCode())->toBe(200);

    return json_decode($response->getContent(), true)['values'];
}

it('skips a path with a segment that is not a string or an integer', function () {
    expect(array_column(storedValues($this->liveRoom, [[['a']], ['title'], [['title' => 1]]]), 'path'))->toBe([['title']])
        ->and(storedValues($this->liveRoom, [[null]]))->toBe([])
        ->and(storedValues($this->liveRoom, [[true]]))->toBe([])
        ->and(storedValues($this->liveRoom, [[1.5]]))->toBe([]);
});

it('refuses a room name with the presence- prefix', function () {
    try {
        storedValues("presence-{$this->liveRoom}", [['title']]);
        $status = 200;
    } catch (Symfony\Component\HttpKernel\Exception\HttpException $e) {
        $status = $e->getStatusCode();
    }
    expect($status)->toBe(422);
});
