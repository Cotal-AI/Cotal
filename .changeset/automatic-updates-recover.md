---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

Automatic updates no longer stall silently. A manual `cotal update --self` that finds the release current now resumes paused automatic updates. A daemon whose first update record could not be saved resumes once the disk accepts writes. On Linux and macOS an updater that hangs is stopped after 30 minutes. A snapshot copy that fails is removed instead of being left behind.
