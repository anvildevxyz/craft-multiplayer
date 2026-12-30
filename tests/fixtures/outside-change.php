<?php
// Changes the e2e entry or draft from outside a co-editing room, as a console command or an import does.
// TARGET=live (default: the canonical entry) or draft (the shared e2e draft). CHANGE: base64
// JSON with the values to set ({"title", "subtitle", "richBody"}, and the native fields "slug",
// "postDate" (a date and time, in the system time zone when it names none) and "authors" (usernames) or "authorIds"; a
// suite cannot quote HTML through the shell). AS_USER=<username>: the save runs as that user.
require_once __DIR__.'/e2e-target.php';
$element = getenv('TARGET') === 'draft'
    ? CraftCms\Cms\Entry\Elements\Entry::find()->draftId(e2eDraftId())->status(null)->one()
    : CraftCms\Cms\Entry\Elements\Entry::find()->id(e2eEntryId())->status(null)->one();
if ($username = getenv('AS_USER')) {
    auth(CraftCms\Cms\Cms::config()->security->getAuthGuard())->setUser(CraftCms\Cms\User\Elements\User::find()->username($username)->one());
}
$change = json_decode(base64_decode((string) getenv('CHANGE')), true) ?: [];
if (isset($change['title'])) {
    $element->title = $change['title'];
}
if (isset($change['slug'])) {
    $element->slug = $change['slug'];
}
if (isset($change['postDate'])) {
    $element->postDate = new DateTime($change['postDate'], new DateTimeZone(CraftCms\Cms\Cms::timezone()));
}
if (isset($change['authors']) || isset($change['authorIds'])) {
    $element->setAuthorIds($change['authorIds'] ?? array_map(
        fn (string $username) => CraftCms\Cms\User\Elements\User::find()->username($username)->status(null)->one()->id,
        $change['authors'],
    ));
}
foreach (['subtitle', 'richBody'] as $handle) {
    if (array_key_exists($handle, $change)) {
        $element->setFieldValue($handle, $change[$handle]);
    }
}
$ok = CraftCms\Cms\Support\Facades\Elements::saveElement($element);
e2eOut($ok ? 'saved' : ['failed' => $element->errors()->toArray()]);
