---
"@cotal-ai/workspace": patch
"@cotal-ai/cli": patch
---

Report a timed-out initial Manager registry read in `ps` or `ps --slots` as `TARGET_UNAVAILABLE`. Keep the broker registry error and return no roster.
