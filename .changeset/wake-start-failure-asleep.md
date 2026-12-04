---
"@cotal-ai/manager": patch
---

A failed start returns the seat to sleep only when the Manager has proof the process start did not happen. The reply says “`<name>`'s wake did not start; `<name>` is still asleep and can be woken again: `<cause>`” (`DEPENDENCY_UNAVAILABLE`, `not-executed`). If the start may have happened, wake and stop still refuse with `OPERATION_UNKNOWN` until exit is proved.
