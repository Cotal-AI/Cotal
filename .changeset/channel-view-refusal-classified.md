---
"@cotal-ai/cli": patch
---

`cotal channel members`, `channel set`, `channel remove` and `channel defaults` on a user-auth space now report a refused, signed-out or unanswered view exchange as a classified refusal (`PERMISSION_DENIED`, `AUTH_REQUIRED` or `DEPENDENCY_UNAVAILABLE`) on every output, and telemetry records its code. They used to print the sentence and exit 1 with no code unless `channel members` ran with `--follow --json`. When a space's user-auth service refuses a credential exchange, telemetry now sends a fixed diagnostic in place of the service's reason, which can name the owner and print the whole grant row.
