<?php
// Gives a field of the e2e entry's layout a condition for users who are not admins (FIELD env: the field
// handle; KIND env: `readonly` (an edit condition), `hidden` (a user condition), or empty to remove both).
// The protected-field suite runs it (tests/run.sh protected).
require_once __DIR__.'/e2e-target.php';
$handle = getenv('FIELD') ?: 'summary';
$kind = getenv('KIND') ?: '';
$adminsOnly = ['class' => CraftCms\Cms\User\Conditions\UserCondition::class, 'conditionRules' => [['class' => CraftCms\Cms\User\Conditions\AdminConditionRule::class, 'value' => true]]];
$entry = CraftCms\Cms\Entry\Elements\Entry::find()->slug('multiplayer-e2e')->status(null)->one() ?? throw new RuntimeException('No e2e entry.');
$type = $entry->getType();
$element = $type->getFieldLayout()->getField($handle);
$element->setEditCondition($kind === 'readonly' ? $adminsOnly : null);
$element->setUserCondition($kind === 'hidden' ? $adminsOnly : null);
e2eOut(CraftCms\Cms\Support\Facades\EntryTypes::saveEntryType($type) ? "$handle: ".($kind ?: 'open') : 'failed');
