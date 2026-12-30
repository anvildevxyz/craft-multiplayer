<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Multiplayer;
use Anvildev\Multiplayer\Relay\Relay;
use Anvildev\Multiplayer\Rooms\Rooms;
use Anvildev\Multiplayer\Tests\Content;
use Illuminate\Support\Facades\Cache;

// The relay's server messages, the refused server types, the recheck of a member, and the answers 410,
// 413 and partial polls.

describe('store', function () {
    beforeEach(function () {
        $this->relay = new Relay(Cache::store('array'));
        $this->room = 'multiplayer.draft.990.1';
    });

    it('gives a server message in `server`, not in `messages`', function () {
        $a = $this->relay->join($this->room, ['id' => 1, 'name' => 'A']);
        $this->relay->publish($this->room, ['t' => 'saved']);

        $r = $this->relay->sync($this->room, $a['conn'], $this->relay->member($this->room, $a['conn'], 1), $a['cursor'], []);
        expect($r['server'])->toBe([['t' => 'saved']])
            ->and($r['messages'])->toBe([]);
    });

    it("never gives a member's own `saved` in `server`", function () {
        $a = $this->relay->join($this->room, ['id' => 1, 'name' => 'A']);
        $b = $this->relay->join($this->room, ['id' => 2, 'name' => 'B']);
        $this->relay->sync($this->room, $b['conn'], $this->relay->member($this->room, $b['conn'], 2), $b['cursor'], [['t' => 'saved']]);

        $r = $this->relay->sync($this->room, $a['conn'], $this->relay->member($this->room, $a['conn'], 1), $a['cursor'], []);
        expect($r['server'])->toBe([])
            ->and($r['messages'])->toBe([['t' => 'saved', 'uid' => 2]]);
    });
});

describe('controller', function () {
    beforeEach(function () {
        $this->c = Content::make();
        $this->room = Rooms::name(Rooms::ENTRY, $this->c->entry->id, 1);
        // The body of a sync request: the connection and cursor of $joined, and the other values of $body.
        $this->sync = fn (array $joined, array $body = []) => $body + ['room' => $this->room, 'conn' => $joined['conn'], 'cursor' => $joined['cursor'], 'messages' => []];
    });

    it('refuses a server message type from a member with 422', function (string $type) {
        $a = relayCall($this->c->admin, 'join', ['room' => $this->room]);

        expect(relayRefusal($this->c->admin, 'sync', ($this->sync)($a, ['messages' => [['t' => $type]]])))->toBe(422);
    })->with(Relay::SERVER_TYPES);

    it('has the same server message types as the browser script', function () {
        preg_match('/const SERVER_TYPES = new Set\(\[([^\]]*)\]\)/', (string) file_get_contents(dirname(__DIR__, 2).'/resources/js/transport.js'), $match);
        preg_match_all("/'([a-z-]+)'/", $match[1] ?? '', $types);

        expect($types[1])->toEqualCanonicalizing(Relay::SERVER_TYPES);
    });

    it('checks a member again after RECHECK_AFTER, and removes a member who lost the co-edit permission', function () {
        $joined = relayCall($this->c->editor, 'join', ['room' => $this->room]);
        $this->c->setEditorCoEdit(false);
        $relay = new Relay(Multiplayer::cache(), Relay::memberTtl(Multiplayer::settings()));

        // Checked recently: the next poll does not check again.
        expect(relayRefusal($this->c->editor, 'sync', ($this->sync)($joined)))->toBe(200);

        // The last check is older than RECHECK_AFTER.
        $member = $relay->member($this->room, $joined['conn'], $this->c->editor->id);
        $relay->sync($this->room, $joined['conn'], ['checked' => time() - Relay::RECHECK_AFTER - 1] + $member, $joined['cursor'], []);

        expect(relayRefusal($this->c->editor, 'sync', ($this->sync)($joined)))->toBe(403)
            ->and($relay->member($this->room, $joined['conn'], $this->c->editor->id))->toBeNull()
            ->and(array_column($relay->members($this->room), 'id'))->not->toContain($this->c->editor->id);
    });

    it('answers 410 for a connection that the room does not know', function () {
        $a = relayCall($this->c->admin, 'join', ['room' => $this->room]);

        expect(relayRefusal($this->c->admin, 'sync', ($this->sync)(['conn' => 'gone'] + $a)))->toBe(410)
            ->and(relayRefusal($this->c->admin2, 'sync', ($this->sync)($a)))->toBe(410);
    });

    it('answers 413 for a body over 512 000 bytes', function () {
        $a = relayCall($this->c->admin, 'join', ['room' => $this->room]);

        expect(relayRefusal($this->c->admin, 'sync', ($this->sync)($a, ['messages' => [['t' => 'upd', 'd' => str_repeat('x', 512_000)]]])))->toBe(413);
    });

    it('gives a backlog over MAX_RESPONSE_BYTES in more than one poll, and loses no message', function () {
        $a = relayCall($this->c->admin, 'join', ['room' => $this->room]);
        $b = relayCall($this->c->admin2, 'join', ['room' => $this->room]);
        $sent = [];
        for ($i = 1; $i <= 5; $i++) {
            $sent[] = str_repeat((string) $i, 450_000);
            relayCall($this->c->admin2, 'sync', ($this->sync)($b, ['messages' => [['t' => 'upd', 'd' => end($sent)]]]));
        }

        $got = [];
        $cursor = $a['cursor'];
        for ($polls = 1; $polls <= 5; $polls++) {
            $r = relayCall($this->c->admin, 'sync', ($this->sync)(['cursor' => $cursor] + $a));
            array_push($got, ...array_column($r['messages'], 'd'));
            $cursor = $r['cursor'];
            if (count($got) === count($sent)) {
                break;
            }
        }

        expect($polls)->toBeGreaterThanOrEqual(2)
            ->and($got)->toBe($sent);
    });
});
