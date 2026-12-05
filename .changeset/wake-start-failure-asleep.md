---
"@cotal-ai/manager": patch
"@cotal-ai/core": patch
---

A failed wake can return a seat to sleep when the Manager proves no process started or proves that the process it started has exited. If the record is `waking`, no process started, and writing it back to `asleep` fails, the Manager keeps custody and replies `OPERATION_UNKNOWN`. When the pre-launch check cannot establish authority, the presence-keeper fence refuses wake, or a proved launch refusal leaves the seat `asleep` without starting a process, the reply says “`<name>`'s wake did not start; `<name>` is still asleep: `<cause>`” (`DEPENDENCY_UNAVAILABLE`, `not-executed`). The reply can also report a failed custody reservation clear. When the broker refuses the clear, an unused reservation can stay on the seat's slot until a later wake replaces it; no shipped runtime reserves custody on a wake. If a wake leaves the seat `waking` with no tracked process or recorded process identity, later wake and stop refuse with `OPERATION_UNKNOWN` and say that custody was kept. Recovery from that state is tracked in [#12194](https://github.com/Cotal-AI/Cotal/issues/12194).
