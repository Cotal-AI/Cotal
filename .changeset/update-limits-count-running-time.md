---
"@cotal-ai/core": patch
"@cotal-ai/cli": patch
---

An update no longer stops a step as too slow because the computer slept or froze while it ran. The release archive check's limits on each npm call and the staging install's idle and overall limits now count the time the update runs, and a pause while the computer sleeps or the update is stopped counts for at most two seconds; each limit and its message are otherwise unchanged. `@cotal-ai/core` exports `runningTimer`, a limit that runs in one-second slices and charges a sleep or a stop at most two seconds.
