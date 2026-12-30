<?php
// Prints the stored title, slug and simple fields of a draft as JSON (DRAFT_ID env, default the e2e draft; LIVE=<username>: see e2e-target.php).
require_once __DIR__.'/e2e-target.php';
$draft = e2eTarget();
$out = ['title' => $draft->title, 'slug' => $draft->slug];
foreach (array_keys(e2eResetValues()) as $handle) {
    $v = $draft->getFieldValue($handle);
    $out[$handle] = match (true) {
        $v instanceof DateTimeInterface => $v->format('Y-m-d H:i'),
        is_object($v) && method_exists($v, 'ids') => $v->ids(),
        $v instanceof Money\Money => $v->getAmount().' '.$v->getCurrency()->getCode(),
        is_object($v) && method_exists($v, 'getUrl') => $v->getUrl(),
        is_object($v) && method_exists($v, 'getValue') => $v->getValue(),
        is_iterable($v) => collect($v)->map(fn ($o) => is_object($o) ? ($o->value ?? (string) $o) : $o)->values()->all(),
        is_object($v) => (string) $v,
        default => $v,
    };
}
$hero = $draft->getFieldValue('hero');
$out['hero'] = ['heroHeading' => $hero?->heroHeading ?? null, 'heroDark' => (bool) ($hero?->heroDark ?? false)];
$blocks = CraftCms\Cms\Support\Facades\Fields::getFieldByHandle('blocks');
$out['blocks'] = CraftCms\Cms\Entry\Elements\Entry::find()->fieldId($blocks->id)->ownerId($draft->id)->status(null)->orderBy('sortOrder')->collect()->map(fn ($e) => $e->getFieldValue('blockText'))->all();
$cards = CraftCms\Cms\Support\Facades\Fields::getFieldByHandle('cards');
$out['cards'] = CraftCms\Cms\Entry\Elements\Entry::find()->fieldId($cards->id)->ownerId($draft->id)->status(null)->orderBy('sortOrder')->collect()->map(fn ($e) => $e->getFieldValue('blockText'))->all();
e2eOut($out);
