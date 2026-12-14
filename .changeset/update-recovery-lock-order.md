---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

Recovering an interrupted update no longer waits on another update that holds npm's global update lock while it holds the update closure lock. Recovery now takes the global lock first and the closure lock second, the same order every other update uses, so two updates can no longer wait on each other until a timeout.
