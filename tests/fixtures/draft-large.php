<?php
// Fills the CKEditor body of a draft (DRAFT_ID, default the e2e draft) with PARAGRAPHS paragraphs of
// about 300 characters each, for the load test. The reset (draft-reset.php) brings the seed body back.
$count = (int) (getenv('PARAGRAPHS') ?: 300);
$html = '<h2>Large body</h2>';
for ($i = 1; $i <= $count; $i++) {
    $html .= "<p>Paragraph $i. ".str_repeat('Some words that make the paragraph long enough to look real. ', 5).'</p>';
}
require_once __DIR__.'/e2e-target.php';
$draft = CraftCms\Cms\Entry\Elements\Entry::find()->draftId((int) (getenv('DRAFT_ID') ?: e2eDraftId()))->status(null)->one();
$draft->setFieldValue('richBody', $html);
CraftCms\Cms\Support\Facades\Elements::saveElement($draft);
echo "body: $count paragraphs, ", strlen($html), " characters\n";
