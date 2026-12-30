<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Comments\CommentAnchors;
use Illuminate\Database\Migrations\Migration;

/**
 * The plugin's tables on install, and their removal on uninstall. Craft runs this file only then, and it
 * marks dated migrations as done on install: a dated migration is only for an update of a released version.
 */
return new class extends Migration
{
    public function up(): void
    {
        CommentAnchors::createTable();
    }

    public function down(): void
    {
        CommentAnchors::dropTable();
    }
};
