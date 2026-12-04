---
"@cotal-ai/manager": patch
"@cotal-ai/core": patch
---

A failed wake returns the seat to sleep when the Manager proves no process started or proves that the process it started has exited. For a proved refusal before start, the reply says “`<name>`'s wake did not start; `<name>` is still asleep and can be woken again: `<cause>`” (`DEPENDENCY_UNAVAILABLE`, `not-executed`). If the start may have happened and no process identity was recorded, wake and stop refuse with `OPERATION_UNKNOWN` and say that custody was kept. Recovery from that state is tracked in [#12194](https://github.com/Cotal-AI/Cotal/issues/12194).
