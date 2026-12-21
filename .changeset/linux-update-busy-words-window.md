---
"@cotal-ai/desktop": patch
"cotal-ai": patch
---

On Linux, the app can now show that an update didn't run because another software update was running. It reads a new run result, busy, and says "Another software update was running, so Cotal didn’t update.", with no administrator install offered. The updater does not write it yet; a later change makes it wait for the package lock and write it when the lock stays held.
