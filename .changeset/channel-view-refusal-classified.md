---
"@cotal-ai/cli": patch
---

`cotal channel members`, `channel set`, `channel remove` and `channel defaults` on a user-auth space now report a refused, signed-out or unanswered view exchange as a classified refusal (`PERMISSION_DENIED`, `AUTH_REQUIRED` or `DEPENDENCY_UNAVAILABLE`). The exit code changes from 1 to 2. With `--json`, stdout now carries the failure envelope. Without it, stderr shows the standard failure report, with the same sentence, its code and the space, in place of the single `✗` line. Telemetry records the code. Before, the command printed the sentence and exited 1 with no code, unless `channel members` ran with `--follow --json`. When a space's user-auth service refuses a credential exchange, telemetry now sends a fixed diagnostic in its existing `errorMessage` field in place of the service's reason, which can name the owner and print the whole grant row.
