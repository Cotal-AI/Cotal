---
"@cotal-ai/cli": patch
"cotal-ai": patch
---

On Linux, `cotal update` can now report that an update didn't run because another software update was running. It reads the system updater's new run result, busy, as a failure that changed nothing and says "Another software update was running, so Cotal didn’t update.". The updater does not write it yet; a later change makes it wait for the package lock and write it when the lock stays held.
