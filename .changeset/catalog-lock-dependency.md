---
"@cotal-ai/core": patch
"@cotal-ai/cli": patch
---

`cotal sync` and other commands with a JSON output, such as `cotal ps` and `cotal history`, now refuse with `DEPENDENCY_UNAVAILABLE` (exit 2) before they do anything when another process holds the space catalog sync for more than 30 seconds. They used to exit 3 with `OPERATION_UNKNOWN`. With `--json` the refusal is a `refused` envelope. Other commands, such as `cotal chat`, still exit 1. Their line now says what is in the way, and the next step follows on its own line.

The next step depends on what holds the lock. When the process in the way still has the start token its lock record holds, the step is to retry once it finishes, or, if it is wedged, to stop it first and then remove the lock file only if it remains. When the token cannot be read or does not match, as is always the case on Windows, no process is named to stop. For a process that is clearing a stale lock, the file to remove is its `.reclaim` file. A `.reclaim` file left by an interrupted reclaim, which no running process holds, now stops these commands the same way. It used to exit 3 too.

Telemetry records `DEPENDENCY_UNAVAILABLE` for these stops, with fixed text and no stack, for both kinds of command. The process ID and the lock file stay local. `cotal app-identity` keeps its previous error text, and `cotal login` and the daemon are unchanged.

`@cotal-ai/core` exports two new error classes from its main entry and from `@cotal-ai/core/advisory-lock`. A lock wait that runs out throws `LockTimeoutError`, and an interrupted reclaim throws `LockReclaimError`. Their messages are unchanged, their `name` stays `Error`, and their fields are not enumerable, so they print and serialize as before.
