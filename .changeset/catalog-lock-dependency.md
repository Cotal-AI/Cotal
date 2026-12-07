---
"@cotal-ai/core": patch
"@cotal-ai/cli": patch
---

A command with a JSON output, such as `cotal ps` or `cotal history`, that waits more than 30 seconds for another process's space catalog sync now refuses with `DEPENDENCY_UNAVAILABLE` (exit 2) before it does anything. It used to exit 3 with `OPERATION_UNKNOWN`. With `--json` the refusal is a `refused` envelope. Other commands, such as `cotal chat`, still exit 1, and their message now names the process in the way and gives the next step on its own line.

The next step depends on what holds the lock. For a running holder it is to retry once that process finishes, or, if it is wedged, to stop it first and then remove the lock file only if it remains. A process that is clearing a stale lock is named the same way, and its `.reclaim` file is the one to remove. When the lock's record cannot confirm which process took it, as on Windows, the next step names no process to stop.

Telemetry records `DEPENDENCY_UNAVAILABLE` for this stop, with fixed text, for both kinds of command. The process ID and the lock file stay local.

`@cotal-ai/core` adds `LockTimeoutError`, which a lock wait throws when it runs out. Its message is unchanged.
