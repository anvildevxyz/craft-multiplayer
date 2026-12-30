<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Comments\CommentAnchors;
use Anvildev\Multiplayer\Rooms\ActiveRooms;
use Anvildev\Multiplayer\Rooms\Rooms;
use Anvildev\Multiplayer\Tests\Content;
use Anvildev\Multiplayer\Tests\RecordingRoomMessages;
use CraftCms\Cms\Activity\ActivityComments;
use CraftCms\Cms\Activity\EventTypes\CommentCreated;
use CraftCms\Cms\Activity\Models\ActivityEvent;
use CraftCms\Cms\Cms;
use CraftCms\Cms\Entry\Elements\Entry;
use CraftCms\Cms\Support\Facades\Drafts;
use CraftCms\Cms\Support\Facades\Elements;
use CraftCms\Cms\User\Notifications\ActivityMentionNotification;
use Illuminate\Support\Defer\DeferredCallbackCollection;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Notification;
use Illuminate\Support\Facades\Schema;

// Anchored comments: a Craft comment on selected text, with an anchor in the plugin's table.

beforeEach(function () {
    $this->c = Content::make();
    $this->c->entry->setFieldValue('subtitle', 'The first sentence is short. The second sentence is much too long.');
    Elements::saveElement($this->c->entry);
    $this->actingAs($this->c->admin, Cms::config()->security->getAuthGuard());
    settingsWith(['anchoredComments' => true]);
    $this->comment = fn (array $body = []) => $this->postJson(actionUrl('comments'), $body + [
        'elementId' => $this->c->entry->id,
        'siteId' => $this->c->entry->siteId,
        'markdown' => 'Make it shorter.',
        'fieldPath' => 'fields.subtitle',
        'quote' => 'much too long',
        'prefix' => 'The second sentence is ',
        'suffix' => '.',
    ]);
    $this->anchors = fn (array $body = []) => $this->postJson(actionUrl('comments/anchors'), $body + [
        'elementId' => $this->c->entry->id,
        'siteId' => $this->c->entry->siteId,
    ]);
});

it('has the anchor table after the install; the uninstall drops it', function () {
    expect(Schema::hasTable(CommentAnchors::TABLE))->toBeTrue()
        ->and(Schema::getColumnListing(CommentAnchors::TABLE))->toContain('commentId', 'elementId', 'siteId', 'fieldPath', 'quote', 'prefix', 'suffix');
    $install = require dirname(__DIR__, 2).'/database/migrations/Install.php';

    // No real CREATE or DROP here: MySQL would commit the test's database transaction.
    Schema::shouldReceive('dropIfExists')->once()->with(CommentAnchors::TABLE);
    $install->down();
    Schema::shouldReceive('hasTable')->once()->with(CommentAnchors::TABLE)->andReturn(false);
    Schema::shouldReceive('create')->once()->with(CommentAnchors::TABLE, Mockery::type(Closure::class));
    $install->up();
});

it('creates a Craft comment on the element and its anchor', function () {
    $answer = ($this->comment)()->assertOk()->json('anchor');

    $event = ActivityEvent::query()->findOrFail($answer['commentId']);
    expect($event->eventType)->toBe(CommentCreated::class)
        ->and($event->subjectId)->toBe($this->c->entry->uid)
        ->and($event->data['markdown'])->toBe('Make it shorter.');
    expect(($this->anchors)()->assertOk()->json('anchors'))->toBe([[
        'commentId' => $answer['commentId'],
        'fieldPath' => 'fields.subtitle',
        'quote' => 'much too long',
        'prefix' => 'The second sentence is ',
        'suffix' => '.',
        'found' => true,
        'author' => $this->c->admin->name,
        'html' => (string) app(ActivityComments::class)->render($event, $this->c->admin),
    ]]);
});

it('tells the rooms of the element about a new, an edited and a deleted anchored comment', function () {
    $messages = RecordingRoomMessages::bind();
    app(ActiveRooms::class)->mark($this->c->entry->id);
    $rooms = [Rooms::name(Rooms::ENTRY, $this->c->entry->id, $this->c->entry->siteId), Rooms::name(Rooms::DRAFT, $this->c->draft->draftId, $this->c->entry->siteId)];
    $sent = function () use ($messages): array {
        app(DeferredCallbackCollection::class)->invoke();
        $rooms = array_map(fn (array $m) => $m[0], array_filter($messages->sent, fn (array $m) => $m[1] === ['t' => 'comments', 'elementId' => $this->c->entry->id]));
        $messages->sent = [];

        return $rooms;
    };

    $id = ($this->comment)()->assertOk()->json('anchor.commentId');
    expect($sent())->toEqualCanonicalizing($rooms);

    $comment = ActivityEvent::query()->findOrFail($id);
    app(ActivityComments::class)->edit($comment, $this->c->admin, 'Make it much shorter.', $this->c->entry);
    expect($sent())->toEqualCanonicalizing($rooms)
        ->and(($this->anchors)()->json('anchors.0.html'))->toContain('Make it much shorter.');

    app(ActivityComments::class)->delete($comment, $this->c->admin);
    expect($sent())->toEqualCanonicalizing($rooms);

    // Craft's own comment has no anchor: no message.
    app(ActivityComments::class)->create($this->c->entry, $this->c->admin, null, 'A comment without an anchor.');
    expect($sent())->toBe([]);
});

it('finds the rooms that show an element: its room and its shared drafts, or the room of a draft that was never published', function () {
    $site = $this->c->entry->siteId;
    expect(Rooms::roomsShowing($this->c->entry))->toEqualCanonicalizing([Rooms::name(Rooms::ENTRY, $this->c->entry->id, $site), Rooms::name(Rooms::DRAFT, $this->c->draft->draftId, $site)]);

    $new = new Entry;
    $new->sectionId = $this->c->entry->sectionId;
    $new->typeId = $this->c->entry->typeId;
    $new->authorId = $this->c->admin->id;
    $new->title = 'Never published';
    expect(Drafts::saveElementAsDraft($new, $this->c->admin->id))->toBeTrue()
        ->and(Rooms::roomsShowing($new))->toBe([Rooms::name(Rooms::DRAFT, $new->draftId, $site)]);
});

it('sends no `comments` message for an element without a room', function () {
    $messages = RecordingRoomMessages::bind();

    ($this->comment)()->assertOk();
    app(DeferredCallbackCollection::class)->invoke();

    expect($messages->sent)->toBe([]);
});

it('sends Craft\'s mention notification', function () {
    Notification::fake();

    ($this->comment)(['markdown' => "Look at this, [@editor](craft-user:{$this->c->editor->id})."])->assertOk();

    Notification::assertSentTo($this->c->editor, ActivityMentionNotification::class);
});

it('says when the stored text does not have the quote any more: orphaned', function () {
    ($this->comment)()->assertOk();
    $this->c->entry->setFieldValue('subtitle', 'All sentences are short now.');
    Elements::saveElement($this->c->entry);

    expect(($this->anchors)()->json('anchors.0.found'))->toBeFalse();
});

it('finds the text by its context when it changed a little', function () {
    ($this->comment)()->assertOk();
    $this->c->entry->setFieldValue('subtitle', 'The first sentence is short. The second sentence is much too lengthy.');
    Elements::saveElement($this->c->entry);

    expect(($this->anchors)()->json('anchors.0.found'))->toBeTrue();
});

it('sends no anchor of a field that the field layout hides from the user: its quote and context are the field\'s text', function () {
    ($this->comment)()->assertOk();
    $this->c->entry->getFieldLayout()->getField('subtitle')->setUserCondition(ADMINS_ONLY);
    $anchors = app(CommentAnchors::class);

    expect($anchors->forElement($this->c->entry, $this->c->entry->siteId, $this->c->admin)[0]['found'])->toBeTrue()
        ->and($anchors->forElement($this->c->entry, $this->c->entry->siteId, $this->c->editor))->toBe([]);

    // A field in a hidden field: its path is below the hidden path.
    ($this->comment)(['fieldPath' => 'fields.subtitle.entries.12.fields.body'])->assertOk();
    expect($anchors->forElement($this->c->entry, $this->c->entry->siteId, $this->c->admin))->toHaveCount(2)
        ->and($anchors->forElement($this->c->entry, $this->c->entry->siteId, $this->c->editor))->toBe([]);
});

it('sends no anchor of a nested entry in a field that the field layout of its owner hides from the user', function () {
    $card = Elements::getElementById($this->c->cardIds[0]);
    $card->setFieldValue('blockText', 'A card with a secret text.');
    Elements::saveElement($card);
    ($this->comment)(['elementId' => $card->id, 'fieldPath' => 'fields.blockText', 'quote' => 'secret', 'prefix' => 'A card with a ', 'suffix' => ' text.'])->assertOk();
    $anchors = app(CommentAnchors::class);
    expect($anchors->forElement($card, $card->siteId, $this->c->editor))->toHaveCount(1);

    $this->c->entry->getFieldLayout()->getField('cards')->setUserCondition(ADMINS_ONLY);

    expect($anchors->forElement($card, $card->siteId, $this->c->admin))->toHaveCount(1)
        ->and($anchors->forElement($card, $card->siteId, $this->c->editor))->toBe([]);
});

it('sends no anchor of a field that the field layout of the page\'s element hides (a draft with another layout)', function () {
    ($this->comment)(['fieldPath' => 'fields.blockText'])->assertOk();
    $card = Elements::getElementById($this->c->cardIds[0]);
    $card->getFieldLayout()->getField('blockText')->setUserCondition(ADMINS_ONLY);
    $anchors = app(CommentAnchors::class);

    expect($anchors->forElement($this->c->entry, $this->c->entry->siteId, $this->c->editor))->toHaveCount(1)
        ->and($anchors->forElement($this->c->entry, $this->c->entry->siteId, $this->c->editor, $card))->toBe([]);
});

it('finds a changed quote with a limited cost when the context is very often in the text', function () {
    $anchor = ['quote' => str_repeat('b', CommentAnchors::MAX_QUOTE), 'prefix' => str_repeat('a', 16), 'suffix' => str_repeat('a', 16)];
    $start = microtime(true);

    expect(CommentAnchors::find($anchor, str_repeat('a', 20000)))->toBeNull()
        ->and(microtime(true) - $start)->toBeLessThan(2.0);
});

it('deletes the anchor when Craft deletes the comment', function () {
    $id = ($this->comment)()->json('anchor.commentId');

    app(ActivityComments::class)->delete(ActivityEvent::query()->findOrFail($id), $this->c->admin);

    expect(DB::table(CommentAnchors::TABLE)->where('commentId', $id)->exists())->toBeFalse()
        ->and(($this->anchors)()->json('anchors'))->toBe([]);
});

it('keeps the anchor on the canonical entry when a draft with the comment is applied', function () {
    $draft = Drafts::createDraft($this->c->entry, $this->c->admin->id, provisional: true);
    $id = ($this->comment)(['elementId' => $this->c->entry->id, 'draftId' => $draft->draftId, 'provisional' => true])->assertOk()->json('anchor.commentId');
    expect((int) DB::table(CommentAnchors::TABLE)->where('commentId', $id)->value('elementId'))->toBe((int) $this->c->entry->id);

    Drafts::applyDraft($draft);

    expect(collect(($this->anchors)()->json('anchors'))->pluck('commentId')->all())->toBe([$id]);
});

it('refuses a comment while the setting is off, and a user who may not view the element', function () {
    settingsWith(['anchoredComments' => false]);
    ($this->comment)()->assertNotFound();
    ($this->anchors)()->assertNotFound();

    settingsWith(['anchoredComments' => true]);
    // The editor may co-edit News entries, but not view the asset.
    $this->actingAs($this->c->editor, Cms::config()->security->getAuthGuard());
    ($this->comment)(['elementId' => $this->c->asset->id, 'siteId' => $this->c->asset->siteId])->assertForbidden();
});

it('refuses an anchor without a quote or with a path that is not a field', function (array $body) {
    ($this->comment)($body)->assertUnprocessable();
})->with([
    'no quote' => [['quote' => '']],
    'a quote that is too long' => [['quote' => str_repeat('a', CommentAnchors::MAX_QUOTE + 1)]],
    'not a field path' => [['fieldPath' => 'title<script>']],
    // The rules check the context as the page sent it, with its spaces.
    'a context that is too long' => [['prefix' => str_repeat(' ', CommentAnchors::CONTEXT).'x']],
]);

it('finds an anchor: exact, the best context, by context after a small change, orphaned', function () {
    $anchor = ['quote' => 'cat', 'prefix' => 'the black ', 'suffix' => ' sleeps'];

    expect(CommentAnchors::find($anchor, 'A cat. And the black cat sleeps.'))->toBe(['from' => 21, 'to' => 24])
        ->and(CommentAnchors::find($anchor, 'Now the black cats sleeps.'))->toBe(['from' => 14, 'to' => 17])
        ->and(CommentAnchors::find(['quote' => 'grey cat', 'prefix' => 'the ', 'suffix' => ' sleeps'], 'Now the gray cat sleeps.'))->toBe(['from' => 8, 'to' => 16])
        ->and(CommentAnchors::find($anchor, 'Only dogs here.'))->toBeNull()
        ->and(CommentAnchors::find(['quote' => 'ü', 'prefix' => 'ä', 'suffix' => ''], 'äüö'))->toBe(['from' => 1, 'to' => 2]);
});

it('does not find a short quote without its context: the same word in other text is not the commented text', function () {
    $anchor = ['quote' => 'is', 'prefix' => 'The first sentence ', 'suffix' => ' short.'];

    // Only the spaces around the word are the same: no proof.
    expect(CommentAnchors::find($anchor, 'The second one is much too long.'))->toBeNull()
        ->and(CommentAnchors::find($anchor, 'Now the first sentence is short.'))->toBe(['from' => 23, 'to' => 25])
        // 4 characters of the context are enough, on one side or on both.
        ->and(CommentAnchors::find($anchor, 'Our sentence is long.'))->toBe(['from' => 13, 'to' => 15])
        // An anchor with less context needs all of it.
        ->and(CommentAnchors::find(['quote' => 'is', 'prefix' => ' ', 'suffix' => ' '], 'This is it.'))->toBe(['from' => 5, 'to' => 7])
        ->and(CommentAnchors::find(['quote' => 'is', 'prefix' => '', 'suffix' => ''], 'This'))->toBe(['from' => 2, 'to' => 4])
        // The context counts in UTF-16 code units, as in the browser: two of three emoji are 4 units.
        ->and(CommentAnchors::find(['quote' => 'is', 'prefix' => '😀😀', 'suffix' => '😀'], 'x😀😀isx'))->toBe(['from' => 3, 'to' => 5])
        // A quote of NEAR characters or more needs no context.
        ->and(CommentAnchors::find(['quote' => 'much too long now', 'prefix' => 'abc ', 'suffix' => ' def'], 'It is much too long now.'))->toBe(['from' => 6, 'to' => 23]);
});

it('stops the search for a changed quote after MAX_WORK steps, and counts the steps', function () {
    // Each place costs 1000 × 1000 steps: the search compares 4 of the 6 places.
    $quote = str_repeat('b', CommentAnchors::MAX_QUOTE);
    $place = fn (string $between) => '[0123456789abcdef]'.$between.'{0123456789abcdef}';
    $anchor = ['quote' => $quote, 'prefix' => '[0123456789abcdef]', 'suffix' => '{0123456789abcdef}'];
    $changed = 'c'.substr($quote, 1);
    $other = str_repeat('c', CommentAnchors::MAX_QUOTE);
    $work = 0;

    expect(CommentAnchors::find($anchor, str_repeat($place($other), 5).$place($changed), $work))->toBeNull()
        ->and($work)->toBe(CommentAnchors::MAX_WORK);
    // The first place is always compared, and a later search adds its steps.
    expect(CommentAnchors::find($anchor, $place($changed), $work))->toBe(['from' => 18, 'to' => 1018])
        ->and($work)->toBe(CommentAnchors::MAX_WORK + 1_000_000);
    // An exact quote costs no steps.
    expect(CommentAnchors::find($anchor, $place($quote), $work))->not->toBeNull()
        ->and($work)->toBe(CommentAnchors::MAX_WORK + 1_000_000);
});

it('gives no `found` for the anchors after the step budget of one request', function () {
    $quote = str_repeat('b', CommentAnchors::MAX_QUOTE);
    $count = intdiv(CommentAnchors::REQUEST_WORK, CommentAnchors::MAX_QUOTE ** 2) + 1;
    for ($i = 0; $i < $count; $i++) {
        ($this->comment)(['quote' => $quote, 'prefix' => '[0123456789abcdef]', 'suffix' => '{0123456789abcdef}'])->assertOk();
    }
    ($this->comment)()->assertOk();
    $this->c->entry->setFieldValue('subtitle', '[0123456789abcdef]'.str_repeat('c', CommentAnchors::MAX_QUOTE).'{0123456789abcdef} is much too long.');
    Elements::saveElement($this->c->entry);

    $found = collect(($this->anchors)()->assertOk()->json('anchors'))->pluck('found');

    // The last long quote and the normal comment after it: not searched, so not orphaned.
    expect($found->all())->toBe([...array_fill(0, $count - 1, false), null, null]);
});

it('refuses a comment on an element that has the most anchors, and lists the newest anchors', function () {
    $comments = app(ActivityComments::class);
    $ids = [];
    for ($i = 0; $i <= CommentAnchors::MAX_ANCHORS; $i++) {
        $ids[] = $id = $comments->create($this->c->entry, $this->c->admin, null, "Comment $i")->id;
        // One anchor more than the limit, as two requests at the same moment can store.
        app(CommentAnchors::class)->create($id, (int) $this->c->entry->id, $this->c->entry->siteId, ['fieldPath' => 'fields.subtitle', 'quote' => 'much too long', 'prefix' => '', 'suffix' => '']);
    }

    ($this->comment)()->assertUnprocessable()->assertJsonPath('message', 'This element has 200 comments on text. It cannot have more. Delete a comment first.');
    expect(ActivityEvent::query()->eventTypes(CommentCreated::class)->count())->toBe(CommentAnchors::MAX_ANCHORS + 1)
        ->and(collect(($this->anchors)()->assertOk()->json('anchors'))->pluck('commentId')->all())->toBe(array_slice($ids, 1));

    // Another site of the element has its own limit, and a deleted comment makes room.
    $comments->delete(ActivityEvent::query()->findOrFail($ids[0]), $this->c->admin);
    $comments->delete(ActivityEvent::query()->findOrFail($ids[1]), $this->c->admin);
    ($this->comment)()->assertOk();
});

it('makes the text of an HTML value: blocks that are not empty, joined by a new line', function () {
    expect(CommentAnchors::textOf('<p>One &amp; two</p><p></p><blockquote><p>Three<br>four</p></blockquote><ul><li>Five</li></ul>'))
        ->toBe("One & two\nThree\nfour\nFive")
        // An inline image is one character, as in the editor; the image of a figure is no text.
        ->and(CommentAnchors::textOf('<p>A <img src="a.png"> b</p><figure class="image"><img src="b.png"><figcaption>Cap</figcaption></figure>'))
        ->toBe("A \u{FFFC} b\nCap");
});
