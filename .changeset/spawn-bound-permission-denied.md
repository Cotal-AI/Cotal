---
"@cotal-ai/manager": patch
---

A spawn refused by the static delegation bound now carries `permission-denied` with outcome `not-executed`, as `define-persona` already does for the same bound. Before, the refusal had no code, so it was reported as `failed-precondition` and `cotal spawn` printed `LIFECYCLE_BLOCKED`, which reads as a state to wait out rather than a grant the spawner lacks. The message, the exit code and the no-launch guarantee are unchanged.
