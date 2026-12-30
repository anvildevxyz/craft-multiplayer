<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Rooms\Rooms;
use Anvildev\Multiplayer\Rooms\SaveListener;
use Anvildev\Multiplayer\Tests\Content;
use Anvildev\Multiplayer\Tests\RecordingRoomMessages;
use CraftCms\Cms\Cms;
use CraftCms\Cms\Entry\Elements\Entry;
use CraftCms\Cms\Support\Facades\Drafts;
use CraftCms\Cms\Support\Facades\Elements;

// The room of a nested entry on its own edit page, with two sites: the rooms of the other site.

beforeEach(function () {
    $this->site2 = Content::addSite()->id;
    $this->c = Content::make();
    $this->card = $this->c->cardIds[0];
    $this->rooms = [1 => Rooms::name(Rooms::ENTRY, $this->card, 1), 2 => Rooms::name(Rooms::ENTRY, $this->card, $this->site2)];
    foreach ([1, $this->site2] as $siteId) {
        expect(app(Rooms::class)->join($this->c->admin, Rooms::ENTRY, $this->card, $siteId))->toBeArray();
    }
    $this->messages = RecordingRoomMessages::bind();
    auth(Cms::config()->security->getAuthGuard())->setUser($this->c->admin);
});

it('sends nothing to the nested entry\'s rooms of both sites for a save of the owner with no new value', function () {
    auth(Cms::config()->security->getAuthGuard())->forgetUser();
    $owner = Entry::find()->id($this->c->entry->id)->siteId(1)->status(null)->one();
    $owner->setFieldValue('cards', $owner->getFieldValue('cards')->collect());
    Elements::saveElement($owner) || throw new RuntimeException('owner');

    expect(messagesIn($this, $this->rooms[1]))->toBe([])
        ->and(messagesIn($this, $this->rooms[2]))->toBe([]);
});

it('sends `saved` to the nested entry\'s room of the site, and `saved` with `otherSite` to its room of the other site, when a member saves a new value', function () {
    $draft = Drafts::createDraft(Entry::find()->id($this->card)->siteId(1)->status(null)->one(), $this->c->admin->id, provisional: true);
    $draft->setFieldValue('blockText', 'A new value');
    Elements::saveElement($draft) || throw new RuntimeException('draft');
    request()->headers->set(SaveListener::ROOM_HEADER, $this->rooms[1]);
    Drafts::applyDraft($draft);

    expect(messagesIn($this, $this->rooms[1]))->toBe([['t' => 'saved', 'by' => Rooms::member($this->c->admin)]])
        ->and(messagesIn($this, $this->rooms[2]))->toBe([['t' => 'saved', 'otherSite' => true, 'by' => Rooms::member($this->c->admin)]]);
});
