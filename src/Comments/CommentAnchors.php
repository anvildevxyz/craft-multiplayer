<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Comments;

use Anvildev\Multiplayer\Multiplayer;
use Anvildev\Multiplayer\Rooms\ActiveRooms;
use Anvildev\Multiplayer\Rooms\FieldPolicy;
use Anvildev\Multiplayer\Rooms\RoomMessages;
use Anvildev\Multiplayer\Rooms\Rooms;
use CraftCms\Cms\Activity\ActivityComments;
use CraftCms\Cms\Activity\EventTypes\CommentCreated;
use CraftCms\Cms\Activity\EventTypes\CommentDeleted;
use CraftCms\Cms\Activity\EventTypes\CommentEdited;
use CraftCms\Cms\Activity\Models\ActivityEvent;
use CraftCms\Cms\Database\Table;
use CraftCms\Cms\Element\Contracts\ElementInterface;
use CraftCms\Cms\Element\Contracts\NestedElementInterface;
use CraftCms\Cms\Support\Facades\Elements;
use CraftCms\Cms\User\Elements\User;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Collection;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Facades\Schema;
use Stringable;
use Throwable;

/**
 * Comment anchors: the link from a Craft element comment to the text that it is about.
 *
 * An anchor is a text-quote selector, not a Yjs position (the Yjs document ends with the session): the
 * field path in its scope (`fields.richBody` of the page's element, or of the nested entry of a
 * slideout), the quoted text, and up to CONTEXT characters before it (prefix) and after it (suffix).
 * The table row links the anchor to the comment (Craft's activity event ID of the CommentCreated
 * event), the canonical element (the comment's subject) and the site. The comment is a normal Craft
 * comment: without the plugin, it shows as an element comment.
 *
 * find() gets the anchor's range in a field's text: the exact quote (the best context when the quote is
 * there more than once), else the text between the context (when the quote changed a little), else
 * null: the comment is orphaned. resources/js/comment-anchors.js has the same rules for the live text.
 *
 * A field's text: the text of each block that is not empty, joined by "\n" (textOf()).
 */
final class CommentAnchors
{
    public const string TABLE = 'multiplayer_comment_anchors';

    /** Characters of context before and after the quote. */
    public const int CONTEXT = 32;

    /** The longest quote, in characters. */
    public const int MAX_QUOTE = 1000;

    /** The text between the context must be at least this like the quote (0 to 1). */
    public const float MIN_SIMILARITY = 0.5;

    /** The part of the context that find() looks for when the quote changed. */
    private const int NEAR = 16;

    /**
     * An exact quote shorter than NEAR needs this many characters of its context around it (or all of
     * its context, when the anchor has less).
     */
    private const int SHORT_CONTEXT = 4;

    /** The most places after the prefix that find() compares with the quote. */
    private const int MAX_PLACES = 20;

    /**
     * The most steps of the edit distances of one search (the cells of their tables), as in the
     * browser: a long quote in a text that has its context many times stops here.
     */
    public const int MAX_WORK = 4_000_000;

    /** The most steps of all searches of one anchors request: the anchors after it get no `found`. */
    public const int REQUEST_WORK = 2 * self::MAX_WORK;

    /** The most anchors of one element in one site. */
    public const int MAX_ANCHORS = 200;

    /** The tags whose content is a block of text in CKEditor's model (a part of a pattern). */
    private const string BLOCKS = 'p|h[1-6]|li|pre|td|th|figcaption|blockquote|div';

    public function __construct(
        private readonly FieldPolicy $fields,
        private readonly ActivityComments $comments,
        private readonly RoomMessages $messages,
    ) {}

    /** Makes the table when it is not there (the install migration). */
    public static function createTable(): void
    {
        if (Schema::hasTable(self::TABLE)) {
            return;
        }
        Schema::create(self::TABLE, function (Blueprint $table) {
            $table->id();
            $table->unsignedBigInteger('commentId')->unique();
            $table->integer('elementId');
            $table->integer('siteId')->nullable();
            $table->string('fieldPath');
            $table->text('quote');
            $table->string('prefix', 255);
            $table->string('suffix', 255);
            $table->dateTime('dateCreated');
            $table->index(['elementId', 'siteId']);
            // The comment's activity event, the element and the site: their deletion deletes the anchor.
            $table->foreign('commentId')->references('id')->on(Table::ACTIVITYEVENTS)->cascadeOnDelete();
            $table->foreign('elementId')->references('id')->on(Table::ELEMENTS)->cascadeOnDelete();
            $table->foreign('siteId')->references('id')->on(Table::SITES)->cascadeOnDelete();
        });
    }

    public static function dropTable(): void
    {
        Schema::dropIfExists(self::TABLE);
    }

    /**
     * Stores the anchor of a comment. $elementId: the comment's subject (the canonical element).
     *
     * @param  array{fieldPath: string, quote: string, prefix: string, suffix: string}  $anchor
     */
    public function create(int $commentId, int $elementId, ?int $siteId, array $anchor): void
    {
        DB::table(self::TABLE)->insert([
            'commentId' => $commentId,
            'elementId' => $elementId,
            'siteId' => $siteId,
            'fieldPath' => $anchor['fieldPath'],
            'quote' => $anchor['quote'],
            'prefix' => $anchor['prefix'],
            'suffix' => $anchor['suffix'],
            'dateCreated' => now(),
        ]);
    }

    /** Does the element have the most anchors that it can have in the site (MAX_ANCHORS)? */
    public function isFull(int $elementId, ?int $siteId): bool
    {
        return DB::table(self::TABLE)->where('elementId', $elementId)->where('siteId', $siteId)->count() >= self::MAX_ANCHORS;
    }

    /**
     * The anchors of the comments on an element (its canonical element) in a site that Craft did not
     * delete: the newest MAX_ANCHORS. Not the anchors of a field that the field layout hides from the
     * user: their quote and context are the field's text (hiddenPaths()). $page: the element of the user's page, when it is
     * not the canonical element (a draft can have another field layout). Each: commentId, fieldPath,
     * quote, prefix, suffix, and `found`: does the stored value of the field have the text (null when
     * the plugin cannot read the field's text, or when the searches of the request used REQUEST_WORK
     * steps before this anchor)?
     * Also the comment's author (`author`, Craft's label of the user) and its newest text as Craft shows
     * it to the user (`html`: Craft's sanitized HTML), for the markers.
     *
     * @return list<array{commentId: int, fieldPath: string, quote: string, prefix: string, suffix: string, found: ?bool, author: ?string, html: ?string}>
     */
    public function forElement(ElementInterface $element, ?int $siteId, User $user, ?ElementInterface $page = null): array
    {
        $rows = DB::table(self::TABLE.' as a')
            ->where('a.elementId', $element->id)
            ->where('a.siteId', $siteId)
            // Craft deletes a comment with a CommentDeleted event; the listener deletes the anchor, and
            // this check covers an anchor whose comment was deleted before the listener ran.
            ->whereNotExists(ActivityEvent::query()->eventTypes(CommentDeleted::class)->whereColumn('rootEventId', 'a.commentId')->toBase())
            ->orderByDesc('a.id')
            ->limit(self::MAX_ANCHORS)
            ->get(['a.commentId', 'a.fieldPath', 'a.quote', 'a.prefix', 'a.suffix'])
            ->reverse()
            ->values();
        $hidden = $rows->isEmpty() ? null : $this->hiddenPaths($user, $element, $page ?? $element);
        if ($hidden === null) {
            return [];
        }
        // A hidden field covers the fields in it too (a Matrix field, a Content Block).
        $rows = $rows->reject(fn ($row) => array_any($hidden, fn (string $path) => FieldPolicy::covers($path, (string) $row->fieldPath)))->values();
        if ($rows->isEmpty()) {
            return [];
        }
        $texts = [];
        $work = 0;
        $views = $this->views(ActivityEvent::query()->whereIn('id', $rows->pluck('commentId'))->get(), $user);

        return $rows->map(function ($row) use ($element, &$texts, &$work, $views): array {
            $anchor = [
                'commentId' => (int) $row->commentId,
                'fieldPath' => (string) $row->fieldPath,
                'quote' => (string) $row->quote,
                'prefix' => (string) $row->prefix,
                'suffix' => (string) $row->suffix,
            ];
            // An exact quote costs no steps: only the anchors whose text changed use the request's steps.
            $text = $work < self::REQUEST_WORK ? $this->storedText($element, $anchor['fieldPath'], $texts) : null;

            return $anchor
                + ['found' => $text === null ? null : self::find($anchor, $text, $work) !== null]
                + ($views[$anchor['commentId']] ?? ['author' => null, 'html' => null]);
        })->all();
    }

    /**
     * The form paths that the field layouts of the element and of the page's element hide from the user,
     * or null when the user cannot see the element's form at all: a field or a tab of an owner hides the
     * field that holds the element (a nested entry in a slideout), or one that holds its owner.
     *
     * @return list<string>|null
     */
    private function hiddenPaths(User $user, ElementInterface $element, ElementInterface $page): ?array
    {
        $hidden = fn (ElementInterface $of) => array_keys(array_filter($this->fields->protectedPaths($user, $of), fn (string $kind) => $kind === FieldPolicy::HIDDEN));
        for ($nested = $page, $depth = 0; $nested instanceof NestedElementInterface && $depth < 10; $depth++) {
            $owner = $nested->getOwner();
            $field = $nested->getField();
            if ($owner === null || $field === null) {
                break;
            }
            if (array_any($hidden($owner), fn (string $path) => FieldPolicy::covers($path, "fields.$field->handle"))) {
                return null;
            }
            $nested = $owner;
        }

        return array_values(array_unique([...$hidden($element), ...($page === $element ? [] : $hidden($page))]));
    }

    /**
     * The author (Craft's label of the user) and the newest text of comments as Craft shows it to the
     * user (`html`: Craft's sanitized HTML), by comment ID. Three queries for all the comments.
     *
     * @param  Collection<int, ActivityEvent>  $roots  the CommentCreated events
     * @return array<int, array{author: ?string, html: string}>
     */
    public function views(Collection $roots, User $user): array
    {
        $newest = ActivityEvent::query()->whereIn('rootEventId', $roots->pluck('id'))->orderBy('id')->get()->keyBy('rootEventId');
        $currents = $roots->mapWithKeys(fn (ActivityEvent $root) => [$root->id => $newest->get($root->id) ?? $root]);
        $mentioned = $this->comments->mentionedUsers($currents->values());

        return $roots->mapWithKeys(fn (ActivityEvent $root) => [$root->id => [
            'author' => $root->data['author']['label'] ?? null,
            'html' => (string) $this->comments->render($currents[$root->id], $user, $mentioned),
        ]])->all();
    }

    /**
     * The listener of Craft's activity events: a deleted comment loses its anchor. When Craft creates,
     * edits or deletes an anchored comment, the rooms of its element get `comments`.
     */
    public static function onActivityEvent(ActivityEvent $event): void
    {
        if (! in_array($event->eventType, [CommentCreated::class, CommentEdited::class, CommentDeleted::class], true)) {
            return;
        }
        $commentId = (int) ($event->rootEventId ?? $event->id);
        $deleted = $event->eventType === CommentDeleted::class;
        // A comment without an anchor: nothing to delete, and no message.
        if ($deleted && DB::table(self::TABLE)->where('commentId', $commentId)->delete() === 0) {
            return;
        }
        if (Multiplayer::settings()->anchoredComments) {
            // A new comment's anchor is written later in the same transaction: notify() checks it after the commit.
            app(self::class)->notify((string) $event->subjectId, $event->siteId, $deleted ? null : $commentId);
        }
    }

    /**
     * Sends `comments` with the comment's element ID to the rooms that show the element's root element,
     * after the database transaction and after the response: Craft's comment never waits for it or fails
     * with it. Only when the root had a room recently, and (with $commentId) only for an anchored comment.
     * Each page loads the anchors of that element again.
     */
    private function notify(string $subjectUid, ?int $siteId, ?int $commentId): void
    {
        DB::afterCommit(fn () => defer(function () use ($subjectUid, $siteId, $commentId): void {
            try {
                if ($commentId !== null && ! DB::table(self::TABLE)->where('commentId', $commentId)->exists()) {
                    return;
                }
                $elementId = DB::table(Table::ELEMENTS)->where('uid', $subjectUid)->value('id');
                $rootId = $elementId === null ? null : ActiveRooms::rootOf((int) $elementId);
                if ($rootId === null || ! app(ActiveRooms::class)->has($rootId)) {
                    return;
                }
                $root = Elements::getElementById($rootId, null, $siteId);
                foreach ($root === null ? [] : Rooms::roomsShowing($root) as $room) {
                    $this->messages->send($room, ['t' => 'comments', 'elementId' => (int) $elementId]);
                }
            } catch (Throwable $e) {
                Log::warning("[multiplayer] Cannot tell the rooms about a changed comment: {$e->getMessage()}");
            }
        }, always: true));
    }

    /**
     * The range of an anchor in a text: ['from' => int, 'to' => int] in characters, or null (orphaned).
     * The search for a changed quote stops after MAX_WORK steps, and adds its steps to $work.
     *
     * @param  array{quote: string, prefix: string, suffix: string}  $anchor
     * @return array{from: int, to: int}|null
     */
    public static function find(array $anchor, string $text, int &$work = 0): ?array
    {
        $quote = $anchor['quote'];
        if ($quote === '') {
            return null;
        }
        $chars = mb_str_split($text);
        $quoteLength = mb_strlen($quote);
        $prefix = mb_str_split($anchor['prefix']);
        $suffix = mb_str_split($anchor['suffix']);

        // 1. The exact quote: where it is more than once, the place with the most context.
        $best = null;
        $bestScore = -1;
        foreach (self::positions($text, $quote) as $at) {
            $score = self::commonEnd($chars, $at, $prefix) + self::commonStart($chars, $at + $quoteLength, $suffix);
            if ($score > $bestScore) {
                [$best, $bestScore] = [$at, $score];
            }
        }
        // A short quote without its context is most likely the same word in other text: the commented
        // text is gone. Every word has a space on each side, so one character on each side is no proof.
        $lone = $quoteLength < self::NEAR && $bestScore < min(self::SHORT_CONTEXT, self::units($prefix) + self::units($suffix));
        if ($best !== null && ! $lone) {
            return ['from' => $best, 'to' => $best + $quoteLength];
        }

        // 2. The text between the context, when it is like the quote.
        $before = implode('', array_slice($prefix, -self::NEAR));
        $after = implode('', array_slice($suffix, 0, self::NEAR));
        if ($before === '' && $after === '') {
            return null;
        }
        // At most MAX_PLACES places after the prefix, each with the nearest suffix after it: a text with
        // the context very often costs no more time.
        $starts = $before === '' ? [0] : array_map(fn (int $at) => $at + mb_strlen($before), array_slice(self::positions($text, $before), 0, self::MAX_PLACES));
        $ends = $after === '' ? [count($chars)] : self::positions($text, $after);
        $quoteChars = mb_str_split($quote);
        $limit = 2 * $quoteLength + 20;
        $found = null;
        $foundScore = self::MIN_SIMILARITY;
        $e = 0;
        $used = 0;
        foreach ($starts as $from) {
            while ($e < count($ends) && $ends[$e] <= $from) {
                $e++;
            }
            $to = $ends[$e] ?? null;
            $length = $to === null ? 0 : $to - $from;
            // The difference of the lengths alone can make the similarity too small.
            if ($length <= 0 || $length > $limit || 1 - abs($length - $quoteLength) / max($length, $quoteLength) < $foundScore) {
                continue;
            }
            // The first place is always compared.
            if ($used > 0 && $used + $length * $quoteLength > self::MAX_WORK) {
                break;
            }
            $used += $length * $quoteLength;
            $score = self::similarity(array_slice($chars, $from, $length), $quoteChars, $foundScore);
            if ($score >= $foundScore) {
                [$found, $foundScore] = [['from' => $from, 'to' => $to], $score];
            }
        }
        $work += $used;

        return $found;
    }

    /**
     * The text of an HTML value: the text of each block that is not empty, joined by "\n". An inline
     * image is one character (U+FFFC), as in the editor; the image of a figure is no text.
     */
    public static function textOf(string $html): string
    {
        $html = preg_replace('/(<figure\b[^>]*>\s*(?:<a\b[^>]*>\s*)?)<img\b[^>]*>/i', '$1', $html) ?? '';
        $html = preg_replace('/<img\b[^>]*>/i', "\u{FFFC}", $html) ?? '';
        $html = preg_replace('/<br\s*\/?>/i', "\n", $html) ?? '';
        $html = preg_replace('/<(?:'.self::BLOCKS.')(?:\s[^>]*)?>/i', "\n", $html) ?? '';
        $text = html_entity_decode(strip_tags($html), ENT_QUOTES | ENT_HTML5, 'UTF-8');

        return trim(preg_replace('/\n{2,}/', "\n", $text) ?? '', "\n");
    }

    /**
     * The stored text of a field of an element (`fields.{handle}`), or null for another path.
     *
     * @param  array<string, ?string>  $texts  the texts of the fields that the request read before
     */
    private function storedText(ElementInterface $element, string $fieldPath, array &$texts): ?string
    {
        return array_key_exists($fieldPath, $texts) ? $texts[$fieldPath] : ($texts[$fieldPath] = self::readText($element, $fieldPath));
    }

    private static function readText(ElementInterface $element, string $fieldPath): ?string
    {
        if (! preg_match('/^fields\.([A-Za-z][A-Za-z0-9_]*)$/', $fieldPath, $match) || $element->getFieldLayout()?->getFieldByHandle($match[1]) === null) {
            return null;
        }
        $value = $element->getFieldValue($match[1]);
        // The stored HTML, as the editor has it: not the rendered HTML (nested entries, references).
        if (is_object($value) && method_exists($value, 'getRawContent')) {
            return self::textOf($value->getRawContent());
        }

        return $value instanceof Stringable || is_string($value) ? self::textOf((string) $value) : null;
    }

    /**
     * The start indexes (in characters) of a needle in a text.
     *
     * @return list<int>
     */
    private static function positions(string $text, string $needle): array
    {
        $out = [];
        $char = 0;
        $previous = 0;
        for ($byte = strpos($text, $needle); $byte !== false; $byte = strpos($text, $needle, $byte + 1)) {
            $char += mb_strlen(substr($text, $previous, $byte - $previous));
            $previous = $byte;
            $out[] = $char;
        }

        return $out;
    }

    /**
     * The length of a text in UTF-16 code units, as the browser counts the context.
     *
     * @param  list<string>  $chars
     */
    private static function units(array $chars): int
    {
        return count($chars) + count(array_filter($chars, fn (string $char) => strlen($char) === 4));
    }

    /**
     * The length (units()) of the text that the text before $at and $prefix have in common at their ends.
     *
     * @param  list<string>  $chars
     * @param  list<string>  $prefix
     */
    private static function commonEnd(array $chars, int $at, array $prefix): int
    {
        $n = 0;
        $last = count($prefix) - 1;
        while ($n < $at && $n <= $last && $chars[$at - 1 - $n] === $prefix[$last - $n]) {
            $n++;
        }

        return self::units(array_slice($prefix, $last + 1 - $n));
    }

    /**
     * The length (units()) of the text that the text from $at and $suffix have in common at their starts.
     *
     * @param  list<string>  $chars
     * @param  list<string>  $suffix
     */
    private static function commonStart(array $chars, int $at, array $suffix): int
    {
        $n = 0;
        while ($at + $n < count($chars) && $n < count($suffix) && $chars[$at + $n] === $suffix[$n]) {
            $n++;
        }

        return self::units(array_slice($suffix, 0, $n));
    }

    /**
     * 1 minus the edit distance of two texts divided by the longer length, or -1 as soon as it cannot
     * be $min or more.
     *
     * @param  list<string>  $a
     * @param  list<string>  $b
     */
    private static function similarity(array $a, array $b, float $min): float
    {
        $longer = max(count($a), count($b));
        if ($longer === 0) {
            return 1.0;
        }
        // A row whose smallest distance is more than this cannot give a similarity of $min or more.
        $most = (1 - $min) * $longer;
        $row = range(0, count($b));
        foreach ($a as $i => $ca) {
            $previous = $row[0];
            $row[0] = $i + 1;
            $smallest = $row[0];
            foreach ($b as $j => $cb) {
                $current = $row[$j + 1];
                $row[$j + 1] = min($row[$j + 1] + 1, $row[$j] + 1, $previous + ($ca === $cb ? 0 : 1));
                $previous = $current;
                $smallest = min($smallest, $row[$j + 1]);
            }
            if ($smallest > $most) {
                return -1.0;
            }
        }

        return 1 - $row[count($b)] / $longer;
    }
}
