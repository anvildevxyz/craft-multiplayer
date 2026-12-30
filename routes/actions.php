<?php

declare(strict_types=1);

use Anvildev\Multiplayer\Http\AuthController;
use Anvildev\Multiplayer\Http\CardsController;
use Anvildev\Multiplayer\Http\CommentsController;
use Anvildev\Multiplayer\Http\ConfigController;
use Anvildev\Multiplayer\Http\DiagnosticsController;
use Anvildev\Multiplayer\Http\ExitController;
use Anvildev\Multiplayer\Http\IndexPresenceController;
use Anvildev\Multiplayer\Http\KeepController;
use Anvildev\Multiplayer\Http\Middleware\CoEditor;
use Anvildev\Multiplayer\Http\Middleware\Moderator;
use Anvildev\Multiplayer\Http\ModerationController;
use Anvildev\Multiplayer\Http\RelayController;
use Anvildev\Multiplayer\Http\StoredController;
use CraftCms\Cms\Http\Middleware\SendBroadcasts;
use CraftCms\Cms\Http\Middleware\StartSessionWithoutPersistence;
use Illuminate\Session\Middleware\StartSession;
use Illuminate\Support\Facades\Route;
use Illuminate\View\Middleware\ShareErrorsFromSession;

// Actions: /{cpTrigger}/actions/multiplayer/… (Craft adds web, craft.cp, auth and can:accessCp) and
// /{actionTrigger}/multiplayer/… (Craft adds only craft.web). CoEditor gives both the same rule.

// The actions read the session without saving it, as Craft's own polled routes do: a saved session
// would never expire while a tab is open (the relay polls, the heartbeat), and a request would take the
// page's queued notices (SendBroadcasts). The CSRF check still reads the token from the session.
Route::middleware(StartSessionWithoutPersistence::class)
    ->withoutMiddleware([StartSession::class, ShareErrorsFromSession::class, SendBroadcasts::class])
    ->group(function () {
        // The config tells a user without the permission that co-editing is off for them, so it checks itself.
        Route::get('config', ConfigController::class);
        // Moderator actions: the moderate permission, not the co-edit permission.
        Route::middleware([Moderator::class, 'throttle:multiplayer-moderate'])->group(function () {
            Route::post('rooms/end', [ModerationController::class, 'end']);
            Route::post('rooms/remove', [ModerationController::class, 'remove']);
            Route::post('rooms/end-claim', [ModerationController::class, 'endClaim']);
        });
        // The "Test connection" button of the plugin settings: only admins, it checks itself (see DiagnosticsController).
        Route::post('diagnostics', DiagnosticsController::class)->middleware('throttle:multiplayer-join');

        // The actions that join a room and read it: co-editors and watchers.
        Route::middleware(CoEditor::class.':watch')->group(function () {
            // The join checks of a WebSocket page: Echo's channel auth, and the heartbeat (see KeepController).
            Route::middleware('throttle:multiplayer-join')->group(function () {
                Route::post('auth', AuthController::class);
                Route::post('rooms/keep', KeepController::class);
            });
            // The last messages of a WebSocket page that leaves (see ExitController).
            Route::post('rooms/exit', ExitController::class)->middleware('throttle:multiplayer-relay');

            // The HTTP relay, for hosts without a WebSocket service (limits: Multiplayer::boot()).
            Route::middleware('throttle:multiplayer-relay')->group(function () {
                Route::post('relay/join', [RelayController::class, 'join']);
                Route::post('relay/sync', [RelayController::class, 'sync']);
                Route::post('relay/leave', [RelayController::class, 'leave']);
                Route::post('relay/peek', [RelayController::class, 'peek']);
            });
        });

        // The actions that write, and the entry index presence: co-editors only.
        Route::middleware(CoEditor::class)->group(function () {
            // The users who edit the entries of an entry index page now (see IndexPresenceController).
            Route::post('rooms/index', IndexPresenceController::class)->middleware('throttle:multiplayer-index');
            // The stored values of a room's element, after a change from outside the room (see StoredController).
            Route::post('rooms/stored', StoredController::class)->middleware('throttle:multiplayer-cards');

            // Anchored comments: a Craft comment on selected text, and the anchors of an element.
            Route::post('comments', [CommentsController::class, 'store'])->middleware('throttle:multiplayer-comments');
            Route::post('comments/anchors', [CommentsController::class, 'anchors'])->middleware('throttle:multiplayer-anchors');

            // Card lists in a live entry room (see src/Rooms/CardLists.php).
            Route::middleware('throttle:multiplayer-cards')->group(function () {
                Route::post('cards/adopt', [CardsController::class, 'adopt']);
                Route::post('cards/rebase', [CardsController::class, 'rebase']);
            });
        });
    });
