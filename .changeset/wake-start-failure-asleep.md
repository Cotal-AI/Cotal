---
"@cotal-ai/manager": patch
"@cotal-ai/core": patch
---

A failed start returns the seat to sleep only when the Manager has proof the process start did not happen. The reply says “`<name>`'s wake did not start; `<name>` is still asleep and can be woken again: `<cause>`” (`DEPENDENCY_UNAVAILABLE`, `not-executed`). If the start may have happened and no process identity was recorded, wake and stop refuse with `OPERATION_UNKNOWN`. Recovery from that state is tracked in [#12194](https://github.com/Cotal-AI/Cotal/issues/12194).
