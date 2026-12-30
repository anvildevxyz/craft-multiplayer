<?php

declare(strict_types=1);

namespace Anvildev\Multiplayer\Diagnostics;

/**
 * The result of one diagnostics check (see Diagnostics): pass, warn, fail or skip (the check does not
 * apply to the settings), with a message and a fix. JSON has the public properties.
 */
final readonly class CheckResult
{
    public const string PASS = 'pass';

    public const string WARN = 'warn';

    public const string FAIL = 'fail';

    public const string SKIP = 'skip';

    /** @param  string  $fix  what to do; empty for pass and skip */
    public function __construct(
        public string $status,
        public string $message,
        public string $fix = '',
        public string $name = '',
    ) {}

    public static function pass(string $message): self
    {
        return new self(self::PASS, $message);
    }

    public static function skip(string $message): self
    {
        return new self(self::SKIP, $message);
    }

    public static function warn(string $message, string $fix): self
    {
        return new self(self::WARN, $message, $fix);
    }

    public static function fail(string $message, string $fix): self
    {
        return new self(self::FAIL, $message, $fix);
    }

    /** The same result for the check with this name. */
    public function named(string $name): self
    {
        return new self($this->status, $this->message, $this->fix, $name);
    }
}
