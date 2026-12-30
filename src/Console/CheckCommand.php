<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Console;

use Anvildev\Multiplayer\Diagnostics\CheckResult;
use Anvildev\Multiplayer\Diagnostics\Diagnostics;
use Illuminate\Console\Command;
use InvalidArgumentException;

use function CraftCms\Cms\t;

/**
 * `php artisan multiplayer:check [check]`: runs the server checks of the setup (Diagnostics), prints
 * each result, and ends with exit code 1 when a check fails. A deploy script can stop on it.
 *
 * The messages and the fixes are in the app's language. The status words (PASS, WARN, FAIL, SKIP), the
 * check names and the command's description stay English: scripts read them, and Artisan lists every
 * command in English.
 */
class CheckCommand extends Command
{
    protected $signature = 'multiplayer:check {check? : Run only this check (see Diagnostics::CHECKS)}';

    protected $description = 'Checks the setup of live co-editing (Multiplayer): transport, broadcaster, cache store, relay and versions.';

    public function handle(Diagnostics $diagnostics): int
    {
        try {
            $results = $diagnostics->run($this->argument('check'));
        } catch (InvalidArgumentException $e) {
            $this->error($e->getMessage());

            return self::INVALID;
        }

        foreach ($results as $result) {
            $style = [CheckResult::FAIL => 'error', CheckResult::WARN => 'comment', CheckResult::SKIP => null][$result->status] ?? 'info';
            $this->line(sprintf('%-5s %-12s %s', strtoupper($result->status), $result->name, $result->message), $style);
            if ($result->fix !== '') {
                $this->line(sprintf('%18s %s %s', '', t('Fix:', category: 'multiplayer'), $result->fix));
            }
        }

        return Diagnostics::failed($results) ? self::FAILURE : self::SUCCESS;
    }
}
