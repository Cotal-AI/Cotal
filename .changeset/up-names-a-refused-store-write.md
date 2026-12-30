---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

When a part of the stack can't start because the broker failed to write to its store, `cotal up` names that write, its cause and the way out. Until now it said only that the manager did not start in time.
