---
"@cotal-ai/connector-core": patch
---

When the manager does not confirm a `cotal_yield`, for example because its answer timed out, the reply now says what happens next: the result is kept, and the session sends it again by itself while the turn is open. Before, the agent only read that the yield had failed. The `cotal_inbox` notice about posts that could not be read names a pattern such as `team.>` as the channels under `#team`, because `cotal_history` reads one channel at a time.
