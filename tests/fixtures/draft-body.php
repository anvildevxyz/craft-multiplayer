<?php
// Prints the stored richBody of a draft as JSON: DRAFT_ID env (default: the e2e draft; LIVE: see e2e-target.php).
require_once __DIR__.'/e2e-target.php';
$draft = e2eTarget();
e2eOut(['updated' => $draft->dateUpdated->format('H:i:s'), 'body' => (string) $draft->getFieldValue('richBody')]);
