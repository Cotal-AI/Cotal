---
"cotal-ai": patch
---

On macOS and Linux, `cotal daemon stop --json` now says which step did not complete and whether automatic start is on, off or unknown, as it already did on Windows. The message no longer contains the system command it ran.
