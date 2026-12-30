<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Http;

use Anvildev\Multiplayer\Comments\CommentAnchors;
use CraftCms\Cms\Http\Requests\ActivityCommentRequest;

/**
 * A new anchored comment: the comment (markdown, with the rules of Craft's own comment request)
 * and its anchor (fieldPath, quote, prefix, suffix). It finds the element and checks the user as
 * Craft's comment requests do (ActivityRequest: elementId, draftId, siteId; the user may view the
 * element; the comment's subject is the canonical element).
 */
class CommentRequest extends ActivityCommentRequest
{
    /** @return array<string, mixed> */
    #[\Override]
    public function rules(): array
    {
        return [
            ...parent::rules(),
            'fieldPath' => ['required', 'string', 'max:255', 'regex:/^fields\.[A-Za-z0-9_.\-]+$/'],
            'quote' => ['required', 'string', 'max:'.CommentAnchors::MAX_QUOTE],
            'prefix' => ['present', 'nullable', 'string', 'max:'.CommentAnchors::CONTEXT],
            'suffix' => ['present', 'nullable', 'string', 'max:'.CommentAnchors::CONTEXT],
        ];
    }

    /**
     * The quote and its context as the page sent them: Laravel's TrimStrings cuts the spaces at the
     * ends of the input, but they belong to the text. The rules check these values.
     */
    #[\Override]
    protected function prepareForValidation(): void
    {
        parent::prepareForValidation();
        $raw = json_decode($this->getContent(), true);
        if (is_array($raw)) {
            $this->merge(array_filter(array_intersect_key($raw, array_flip(['quote', 'prefix', 'suffix'])), is_string(...)));
        }
    }
}
