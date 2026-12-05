---
"@cotal-ai/manager": patch
"@cotal-ai/core": patch
---

A failed wake returns the seat to sleep when the Manager proves no process started or proves that the process it started has exited. If the Manager cannot write the seat record back to `asleep`, the seat stays `waking`, the Manager keeps custody, and the reply is `OPERATION_UNKNOWN`. For a proved refusal before start, the reply says “`<name>`'s wake did not start; `<name>` is still asleep: `<cause>`” (`DEPENDENCY_UNAVAILABLE`, `not-executed`). If the broker refuses to clear an unused reservation, the reply says so and the reservation can stay on the seat's slot until the next wake replaces it; no shipped runtime reserves custody on a wake. If the start may have happened and no process identity was recorded, wake and stop refuse with `OPERATION_UNKNOWN` and say that custody was kept. Recovery from that state is tracked in [#12194](https://github.com/Cotal-AI/Cotal/issues/12194).
