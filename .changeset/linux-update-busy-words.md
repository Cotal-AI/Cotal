---
"@cotal-ai/desktop": patch
"@cotal-ai/cli": patch
"cotal-ai": patch
---

On Linux, the app and `cotal update` can now show that an update didn't run because another software update was running. They read a new run result, busy, and say "Another software update was running, so Cotal didn’t update.", with no administrator install offered. The updater does not write it yet; a later change makes it wait for the package lock and write it when the lock stays held.
