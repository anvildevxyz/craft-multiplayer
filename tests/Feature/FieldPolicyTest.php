<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Http\CardsController;
use Anvildev\Multiplayer\Multiplayer;
use Anvildev\Multiplayer\Relay\Relay;
use Anvildev\Multiplayer\Rooms\AccessWatcher;
use Anvildev\Multiplayer\Rooms\ActiveRooms;
use Anvildev\Multiplayer\Rooms\CardLists;
use Anvildev\Multiplayer\Rooms\FieldPolicy;
use Anvildev\Multiplayer\Rooms\MemberPolicies;
use Anvildev\Multiplayer\Rooms\Memberships;
use Anvildev\Multiplayer\Rooms\RecentJoins;
use Anvildev\Multiplayer\Rooms\RevokedUsers;
use Anvildev\Multiplayer\Rooms\Rooms;
use Anvildev\Multiplayer\Tests\Content;
use Anvildev\Multiplayer\Tests\RecordingRoomMessages;
use Anvildev\Multiplayer\Tests\SigningBroadcaster;
use CraftCms\Cms\Cms;
use CraftCms\Cms\Entry\Data\EntryType;
use CraftCms\Cms\Entry\Elements\Entry;
use CraftCms\Cms\Field\Matrix;
use CraftCms\Cms\Field\PlainText;
use CraftCms\Cms\FieldLayout\FieldLayout;
use CraftCms\Cms\FieldLayout\LayoutElements\CustomField;
use CraftCms\Cms\FieldLayout\LayoutElements\Entries\EntryTitleField;
use CraftCms\Cms\Support\Facades\EntryTypes;
use CraftCms\Cms\Support\Facades\Fields;
use CraftCms\Cms\Support\Facades\Users;
use Illuminate\Http\Request;
use Symfony\Component\HttpKernel\Exception\HttpException;

// The protected fields of a member (FieldPolicy): hidden fields from the field layout's user conditions,
// read-only fields from its edit conditions, at every depth, and the join answer that carries them.

beforeEach(function () {
    $this->c = Content::make();
    $this->policy = new FieldPolicy;
});

/** The layout of the entry type "textBlock": the entry type of the cards. */
function blockLayout(): FieldLayout
{
    return EntryTypes::getEntryTypeByHandle('textBlock')->getFieldLayout();
}

/**
 * Adds a Matrix field in inline view to the entry's layout. Its entry type "nest" has a text field `deep`,
 * and the Matrix field itself: the entry type nests itself. Returns the entry with the new layout.
 */
function addNestingMatrix(Content $c): Entry
{
    $deep = new PlainText(['name' => 'Deep', 'handle' => 'deep']);
    Fields::saveField($deep) || throw new RuntimeException('deep');
    $nest = new EntryType(['name' => 'Nest', 'handle' => 'nest']);
    EntryTypes::saveEntryType($nest) || throw new RuntimeException('nest');
    $inline = new Matrix(['name' => 'Inline', 'handle' => 'inline', 'viewMode' => Matrix::VIEW_MODE_BLOCKS]);
    $inline->setEntryTypes([$nest->uid]);
    Fields::saveField($inline) || throw new RuntimeException('inline');

    $nest->setFieldLayout(FieldLayout::createFromConfig([
        'type' => Entry::class,
        'tabs' => [['name' => 'Content', 'elements' => [
            ['type' => EntryTitleField::class, 'required' => false],
            ['type' => CustomField::class, 'fieldUid' => $deep->uid, 'editCondition' => ADMINS_ONLY],
            ['type' => CustomField::class, 'fieldUid' => $inline->uid],
        ]]],
    ]));
    EntryTypes::saveEntryType($nest) || throw new RuntimeException('nest layout');

    $article = $c->entry->getType();
    $config = $article->getFieldLayout()->getConfig();
    $config['tabs'][0]['elements'][] = ['type' => CustomField::class, 'fieldUid' => $inline->uid];
    $article->setFieldLayout(FieldLayout::createFromConfig(['type' => Entry::class, ...$config]));
    EntryTypes::saveEntryType($article) || throw new RuntimeException('article layout');

    return Entry::find()->id($c->entry->id)->status(null)->one();
}

it('gives admins and users without conditions an empty list', function () {
    expect($this->policy->protectedPaths($this->c->admin, $this->c->entry))->toBe([])
        ->and($this->policy->protectedPaths($this->c->editor, $this->c->entry))->toBe([]);

    $this->c->entry->getFieldLayout()->getField('subtitle')->setEditCondition(ADMINS_ONLY);
    expect($this->policy->protectedPaths($this->c->admin, $this->c->entry))->toBe([]);
});

it('names a field that an edit condition makes read-only', function () {
    $this->c->entry->getFieldLayout()->getField('subtitle')->setEditCondition(ADMINS_ONLY);

    expect($this->policy->protectedPaths($this->c->editor, $this->c->entry))->toBe(['fields.subtitle' => 'readonly'])
        ->and($this->policy->protectedPaths($this->c->editor, $this->c->draft))->toBe(['fields.subtitle' => 'readonly']);
});

it('names the read-only fields of nested layouts: in a slideout and inline', function () {
    blockLayout()->getField('blockText')->setEditCondition(ADMINS_ONLY);

    // The cards field is in cards view: its entries open in a slideout.
    expect($this->policy->protectedPaths($this->c->editor, $this->c->entry))->toBe(['element:*|fields.blockText' => 'readonly']);

    $this->c->entry->getFieldLayout()->getField('cards')->getField()->viewMode = Matrix::VIEW_MODE_BLOCKS;
    expect($this->policy->protectedPaths($this->c->editor, $this->c->entry))->toBe(['fields.cards.entries.*.fields.blockText' => 'readonly'])
        ->and($this->policy->protectedPaths($this->c->admin, $this->c->entry))->toBe([]);
});

it('ends the walk of an entry type that nests itself, and names its fields at any depth', function () {
    $entry = addNestingMatrix($this->c);

    expect($this->policy->protectedPaths($this->c->editor, $entry))->toBe([
        'fields.inline.entries.*.**.fields.deep' => 'readonly',
        'fields.inline.entries.*.fields.deep' => 'readonly',
    ]);
});

it('names a field that a user condition hides, and a hidden field wins over a read-only one', function () {
    $subtitle = $this->c->entry->getFieldLayout()->getField('subtitle');
    $subtitle->setUserCondition(ADMINS_ONLY);
    expect($this->policy->protectedPaths($this->c->editor, $this->c->entry))->toBe(['fields.subtitle' => 'hidden']);

    $subtitle->setEditCondition(ADMINS_ONLY);
    expect($this->policy->protectedPaths($this->c->editor, $this->c->entry))->toBe(['fields.subtitle' => 'hidden'])
        ->and($this->policy->protectedPaths($this->c->admin, $this->c->entry))->toBe([]);
});

it('names every field of a hidden tab as hidden, also a native field', function () {
    $this->c->entry->getFieldLayout()->getTabs()[0]->setUserCondition(ADMINS_ONLY);
    $paths = $this->policy->protectedPaths($this->c->editor, $this->c->entry);

    // The fields of the tab, not the fields below them: a path covers those.
    expect($paths)->toHaveKeys(['title', 'fields.subtitle', 'fields.cards'])
        ->and(array_values(array_unique($paths)))->toBe(['hidden'])
        ->and(array_filter(array_keys($paths), fn (string $path) => str_contains($path, '|') || str_contains($path, '.entries.')))->toBe([]);
});

it('names a hidden field of a nested layout', function () {
    blockLayout()->getField('blockText')->setUserCondition(ADMINS_ONLY);
    expect($this->policy->protectedPaths($this->c->editor, $this->c->entry))->toBe(['element:*|fields.blockText' => 'hidden']);

    $this->c->entry->getFieldLayout()->getField('cards')->getField()->viewMode = Matrix::VIEW_MODE_BLOCKS;
    expect($this->policy->protectedPaths($this->c->editor, $this->c->entry))->toBe(['fields.cards.entries.*.fields.blockText' => 'hidden']);
});

it('lets a user with a protected field join, with the path in the member data', function (string $setter, string $kind) {
    $rooms = new Rooms;
    $this->c->entry->getFieldLayout()->getField('subtitle')->$setter(ADMINS_ONLY);

    $member = $rooms->join($this->c->editor, 'entry', $this->c->entry->id, 1);
    expect($member)->toBeArray()
        ->and($member['protected'])->toBe(['fields.subtitle' => $kind])
        ->and($rooms->join($this->c->editor, 'draft', $this->c->draft->draftId, 1)['protected'])->toBe(['fields.subtitle' => $kind])
        ->and($rooms->join($this->c->admin, 'entry', $this->c->entry->id, 1)['protected'])->toBe([]);
})->with([
    'read-only' => ['setEditCondition', 'readonly'],
    'hidden' => ['setUserCondition', 'hidden'],
]);

it('puts the protected paths in the relay join answer and in the presence channel auth', function () {
    $this->c->entry->getFieldLayout()->getField('subtitle')->setEditCondition(ADMINS_ONLY);
    $room = Rooms::name(Rooms::ENTRY, $this->c->entry->id, 1);
    Users::activateUser($this->c->editor);

    $joined = relayCall($this->c->editor, 'join', ['room' => $room]);
    expect($joined['members'][0]['protected'] ?? null)->toBe(['fields.subtitle' => 'readonly']);

    SigningBroadcaster::register();
    $this->actingAs($this->c->editor, Cms::config()->security->getAuthGuard());
    $answer = $this->postJson(actionUrl('auth'), ['channel_name' => "presence-$room", 'socket_id' => '123.456'])->assertOk()->json();
    expect(json_decode($answer['channel_data'], true)['user_info']['protected'])->toBe(['fields.subtitle' => 'readonly']);
});

it('gives the paths of the entry type again in a slideout when it nests itself there', function () {
    $article = $this->c->entry->getType();
    $again = new Matrix(['name' => 'Again', 'handle' => 'again', 'viewMode' => Matrix::VIEW_MODE_CARDS]);
    $again->setEntryTypes([$article->uid]);
    Fields::saveField($again) || throw new RuntimeException('again');
    $config = $article->getFieldLayout()->getConfig();
    $config['tabs'][0]['elements'][] = ['type' => CustomField::class, 'fieldUid' => $again->uid];
    $article->setFieldLayout(FieldLayout::createFromConfig(['type' => Entry::class, ...$config]));
    EntryTypes::saveEntryType($article) || throw new RuntimeException('article layout');
    $entry = Entry::find()->id($this->c->entry->id)->status(null)->one();
    $entry->getFieldLayout()->getField('subtitle')->setEditCondition(ADMINS_ONLY);

    expect($this->policy->protectedPaths($this->c->editor, $entry))->toBe([
        'element:*|**.fields.subtitle' => 'readonly',
        'element:*|fields.subtitle' => 'readonly',
        'fields.subtitle' => 'readonly',
    ]);
});

it('refuses a card list change in a cards field that is read-only for the user', function () {
    $this->c->entry->getFieldLayout()->getField('cards')->setEditCondition(ADMINS_ONLY);
    auth(Cms::config()->security->getAuthGuard())->setUser($this->c->editor);
    $request = Request::create('/', 'POST', server: ['CONTENT_TYPE' => 'application/json'], content: json_encode([
        'room' => Rooms::name(Rooms::ENTRY, $this->c->entry->id, 1),
        'ownerId' => $this->c->entry->id,
        'fieldId' => $this->c->cards->id,
        'ids' => [],
    ]));

    expect(fn () => app(CardsController::class)->adopt($request, app(Rooms::class), app(CardLists::class)))
        ->toThrow(fn (HttpException $e) => expect($e->getStatusCode())->toBe(403));
});

it('takes a member out of the room when their protected fields change', function () {
    $room = Rooms::name(Rooms::ENTRY, $this->c->entry->id, 1);
    Users::activateUser($this->c->editor);
    expect((new Rooms)->join($this->c->editor, 'entry', $this->c->entry->id, 1)['protected'])->toBe([]);

    // The same fields: the heartbeat passes.
    expect(keepAnswer($this->c->editor, $room)[0])->toBe(200);

    $this->c->entry->getFieldLayout()->getField('subtitle')->setEditCondition(ADMINS_ONLY);
    $messages = new RecordingRoomMessages;
    (new AccessWatcher(new Rooms, app(Memberships::class), $messages, app(RevokedUsers::class), app(RecentJoins::class)))->check($this->c->editor->id);
    expect($messages->sent)->toBe([[$room, ['t' => 'revoked', 'userId' => $this->c->editor->id]]]);

    // The page's check before it joins again has the room's revoked users. A heartbeat never
    // takes the user off the list, with or without the page's fields: only the join does.
    app(RevokedUsers::class)->add($room, 99);
    $list = [$this->c->editor->id, 99];
    expect(keepAnswer($this->c->editor, $room))->toBe([403, ['ok' => false, 'revoked' => $list]])
        ->and(keepAnswer($this->c->editor, $room, ['protected' => []]))->toBe([403, ['ok' => false, 'revoked' => $list]])
        ->and(keepAnswer($this->c->editor, $room))->toBe([403, ['ok' => false, 'revoked' => $list]])
        ->and(app(RevokedUsers::class)->has($room, $this->c->editor->id))->toBeTrue()
        ->and(app(Memberships::class)->has($this->c->editor->id, $room))->toBeFalse()
        ->and(app(MemberPolicies::class)->of($room, $this->c->editor->id))->toBeNull();

    // The join takes the user off the list, and the heartbeat passes with the fields of that join.
    $joined = (new Rooms)->join($this->c->editor, 'entry', $this->c->entry->id, 1);
    expect($joined['protected'])->toBe(['fields.subtitle' => 'readonly'])
        ->and(keepAnswer($this->c->editor, $room, ['protected' => $joined['protected']]))->toBe([200, ['ok' => true, 'revoked' => [99]]]);
});

it("compares a page's heartbeat with the protected fields of its own join, not of the user's last join", function () {
    $room = Rooms::name(Rooms::ENTRY, $this->c->entry->id, 1);
    Users::activateUser($this->c->editor);
    // The user's two tabs join.
    expect((new Rooms)->join($this->c->editor, 'entry', $this->c->entry->id, 1)['protected'])->toBe([]);

    // A condition changes, and the first tab joins again with the new fields.
    $this->c->entry->getFieldLayout()->getField('subtitle')->setEditCondition(ADMINS_ONLY);
    $now = (new Rooms)->join($this->c->editor, 'entry', $this->c->entry->id, 1)['protected'];
    app(RevokedUsers::class)->add($room, 99);

    // The second tab still has the fields of its own join: it must join again too.
    expect($now)->toBe(['fields.subtitle' => 'readonly'])
        ->and(keepAnswer($this->c->editor, $room, ['protected' => []]))->toBe([403, ['ok' => false, 'revoked' => [99]]])
        ->and(keepAnswer($this->c->editor, $room, ['protected' => $now])[0])->toBe(200);
});

it('compares the heartbeat of a page that sends no fields with the fields of the user\'s last join', function () {
    $room = Rooms::name(Rooms::ENTRY, $this->c->entry->id, 1);
    Users::activateUser($this->c->editor);
    (new Rooms)->join($this->c->editor, 'entry', $this->c->entry->id, 1);
    $this->c->entry->getFieldLayout()->getField('subtitle')->setEditCondition(ADMINS_ONLY);

    // A refused heartbeat records nothing: the next one gets the same answer, until the page joins again.
    expect(keepAnswer($this->c->editor, $room)[0])->toBe(403)
        ->and(keepAnswer($this->c->editor, $room)[0])->toBe(403)
        ->and(app(MemberPolicies::class)->of($room, $this->c->editor->id))->toBe([]);
    (new Rooms)->join($this->c->editor, 'entry', $this->c->entry->id, 1);
    expect(keepAnswer($this->c->editor, $room)[0])->toBe(200);
});

it('refuses a card list change in a read-only cards field that has its own handle in the layout', function () {
    $cards = $this->c->entry->getFieldLayout()->getField('cards');
    $cards->handle = 'teasers';
    $cards->setEditCondition(ADMINS_ONLY);
    auth(Cms::config()->security->getAuthGuard())->setUser($this->c->editor);
    $request = Request::create('/', 'POST', server: ['CONTENT_TYPE' => 'application/json'], content: json_encode([
        'room' => Rooms::name(Rooms::ENTRY, $this->c->entry->id, 1),
        'ownerId' => $this->c->entry->id,
        'fieldId' => $this->c->cards->id,
        'ids' => [],
    ]));

    expect($this->policy->protectedPaths($this->c->editor, $this->c->entry))->toBe(['fields.teasers' => 'readonly'])
        ->and(fn () => app(CardsController::class)->adopt($request, app(Rooms::class), app(CardLists::class)))
        ->toThrow(fn (HttpException $e) => expect($e->getStatusCode())->toBe(403));
});

it('refuses a relay member whose protected fields changed at the next check', function () {
    $room = Rooms::name(Rooms::ENTRY, $this->c->entry->id, 1);
    Users::activateUser($this->c->editor);
    $joined = relayCall($this->c->editor, 'join', ['room' => $room]);
    $this->c->entry->getFieldLayout()->getField('subtitle')->setEditCondition(ADMINS_ONLY);

    // The last check is older than RECHECK_AFTER.
    $relay = new Relay(Multiplayer::cache(), Relay::memberTtl(Multiplayer::settings()));
    $member = $relay->member($room, $joined['conn'], $this->c->editor->id);
    $relay->sync($room, $joined['conn'], ['checked' => time() - Relay::RECHECK_AFTER - 1] + $member, $joined['cursor'], []);

    expect(fn () => relayCall($this->c->editor, 'sync', ['room' => $room, 'conn' => $joined['conn'], 'cursor' => $joined['cursor'], 'messages' => []]))
        ->toThrow(fn (HttpException $e) => expect($e->getStatusCode())->toBe(403));
    expect($relay->member($room, $joined['conn'], $this->c->editor->id))->toBeNull();
});

it('keeps the protected fields of a member who joins again, after the first join\'s 12 hours', function () {
    $room = Rooms::name(Rooms::ENTRY, $this->c->entry->id, 1);
    $policies = app(MemberPolicies::class);
    $policies->remember($room, 5, ['fields.subtitle' => FieldPolicy::READONLY]);

    // A join with the same fields shortly before the first one ends renews it.
    $this->travel(ActiveRooms::TTL - 60)->seconds();
    $policies->remember($room, 5, ['fields.subtitle' => FieldPolicy::READONLY]);
    $this->travel(120)->seconds();

    expect($policies->of($room, 5))->toBe(['fields.subtitle' => FieldPolicy::READONLY])
        ->and($policies->changed($room, 5, []))->toBeTrue();
});

it('covers a form path with a protected path: the field, the paths below it, and wildcards', function (string $pattern, string $path, bool $covers) {
    expect(FieldPolicy::covers($pattern, $path))->toBe($covers);
})->with([
    ['fields.body', 'fields.body', true],
    ['fields.blocks', 'fields.blocks.entries.12.fields.body', true],
    ['fields.blocks.entries.*.fields.body', 'fields.blocks.entries.12.fields.body', true],
    ['fields.blocks.entries.*.fields.body', 'fields.blocks.entries.12.fields.title', false],
    ['fields.a.entries.*.**.fields.body', 'fields.a.entries.1.fields.a.entries.2.fields.body', true],
    ['fields.body', 'fields.bodyText', false],
    ['fields.blocks.entries.12', 'fields.blocks', false],
    ['element:*|fields.body', 'fields.body', false],
]);
