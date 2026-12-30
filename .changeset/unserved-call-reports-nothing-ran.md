---
"@cotal-ai/core": patch
"@cotal-ai/cli": patch
---

A call to an endpoint that nobody serves now says that nothing ran. The call still waits up to its deadline for an instance to start. If the broker confirms by then that nobody received any of its contract reads, the answer is `unavailable` with the outcome `not-executed`, instead of `deadline-exceeded`.
