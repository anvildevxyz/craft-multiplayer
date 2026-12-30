<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Rooms\CardLists;
use Anvildev\Multiplayer\Tests\Content;
use CraftCms\Cms\Database\Table;
use CraftCms\Cms\Entry\Elements\Entry;
use CraftCms\Cms\Support\Facades\Drafts;
use Illuminate\Support\Facades\DB;

// Card lists on two sites: a Matrix field whose cards exist only in their own site (propagation
// method "none"). A card list change in the room of site 1 must not touch the cards of site 2.
// B is admin2.

beforeEach(function () {
    $this->site2 = Content::addSite()->id;
    $this->c = Content::make(siteCards: true);
    $this->lists = app(CardLists::class);
    $this->e = $this->c->entry->id;
    $this->f = $this->c->cards->id;

    // A card of the entry on site 2 only. B's provisional draft (made after it) owns it too.
    $this->entryCard2 = $this->c->addCard(siteEntry($this->e, $this->site2), null, 'Card of site 2')->id;
    $this->draftB = Drafts::createDraft($this->c->entry, $this->c->admin2->id, provisional: true);
    // A card that B's draft owns primarily, on site 2 only.
    $this->draftCard2 = $this->c->addCard(siteEntry($this->draftB->id, $this->site2), null, 'Card of B on site 2')->id;
});

/** An entry or draft, loaded in one site. */
function siteEntry(int $id, int $siteId): Entry
{
    return Entry::find()->id($id)->siteId($siteId)->drafts(null)->provisionalDrafts(null)->status(null)->one()
        ?? throw new RuntimeException("No element $id on site $siteId.");
}

/** The owner's cards of one field that exist in one site, in order. */
function siteCardRows(int $owner, int $fieldId, int $siteId): array
{
    return DB::table(Table::ELEMENTS_OWNERS.' as eo')
        ->join(Table::ENTRIES.' as e', 'e.id', '=', 'eo.elementId')
        ->join(Table::ELEMENTS_SITES.' as es', fn ($join) => $join->on('es.elementId', '=', 'eo.elementId')->where('es.siteId', '=', $siteId))
        ->where('eo.ownerId', $owner)->where('e.fieldId', $fieldId)
        ->orderBy('eo.sortOrder')->pluck('eo.elementId')->map(fn ($id) => (int) $id)->all();
}

it('has cards that exist only in their own site', function () {
    expect(siteCardRows($this->e, $this->f, 1))->toBe($this->c->cardIds)
        ->and(siteCardRows($this->e, $this->f, $this->site2))->toBe([$this->entryCard2])
        ->and(siteCardRows($this->draftB->id, $this->f, $this->site2))->toContain($this->entryCard2, $this->draftCard2);
});

it('leaves the cards of site 2 alone when B takes a new order on site 1', function () {
    $before = DB::table(Table::ELEMENTS_OWNERS)->where('ownerId', $this->draftB->id)->whereIn('elementId', [$this->entryCard2, $this->draftCard2])->orderBy('elementId')->get()->toArray();
    [$first, $second] = $this->c->cardIds;

    $r = $this->lists->adopt($this->c->admin2, $this->e, 1, $this->draftB->id, $this->f, [$second, $first]);

    expect($r['ids'])->toBe([$second, $first])
        ->and(siteCardRows($this->draftB->id, $this->f, 1))->toBe([$second, $first])
        ->and(DB::table(Table::ELEMENTS_OWNERS)->where('ownerId', $this->draftB->id)->whereIn('elementId', [$this->entryCard2, $this->draftCard2])->orderBy('elementId')->get()->toArray())->toEqual($before)
        ->and((int) DB::table(Table::ENTRIES)->where('id', $this->draftCard2)->value('primaryOwnerId'))->toBe($this->draftB->id)
        ->and(Entry::find()->id($this->draftCard2)->siteId($this->site2)->status(null)->exists())->toBeTrue();
});

it('does not delete the site 2 card of B\'s draft when the site 1 list is empty', function () {
    $this->lists->adopt($this->c->admin2, $this->e, 1, $this->draftB->id, $this->f, []);

    expect(siteCardRows($this->draftB->id, $this->f, 1))->toBe([])
        ->and(siteCardRows($this->draftB->id, $this->f, $this->site2))->toContain($this->entryCard2, $this->draftCard2)
        ->and(Entry::find()->id($this->draftCard2)->siteId($this->site2)->status(null)->exists())->toBeTrue();
});

it('rebases on site 1 to the cards of site 1 only', function () {
    expect($this->lists->rebase($this->c->admin2, $this->e, 1, $this->e, $this->f)['ids'])->toBe($this->c->cardIds)
        ->and($this->lists->rebase($this->c->admin2, $this->e, 1, $this->draftB->id, $this->f)['ids'])->toBe($this->c->cardIds)
        ->and(siteCardRows($this->draftB->id, $this->f, $this->site2))->toContain($this->entryCard2, $this->draftCard2)
        ->and($this->lists->rebase($this->c->admin2, $this->e, $this->site2, $this->e, $this->f)['ids'])->toBe([$this->entryCard2]);
});

it('keeps the addresses in the room of site 2: they are not localized', function () {
    $address = new CraftCms\Cms\Address\Elements\Address;
    $address->fieldId = $this->c->address->id;
    $address->setOwnerId($this->e);
    $address->setPrimaryOwnerId($this->e);
    $address->countryCode = 'CH';
    $address->title = 'Office';
    CraftCms\Cms\Support\Facades\Elements::saveElement($address) || throw new RuntimeException('address: '.json_encode($address->errors()->toArray()));
    $draftB = siteEntry($this->draftB->id, $this->site2);

    expect($this->lists->adopt($this->c->admin2, $this->e, $this->site2, $draftB->id, $this->c->address->id, [$address->id])['ids'])->toBe([$address->id])
        ->and($this->lists->rebase($this->c->admin2, $this->e, $this->site2, $draftB->id, $this->c->address->id)['ids'])->toBe([$address->id]);
});
