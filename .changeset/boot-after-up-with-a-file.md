---
"@cotal-ai/cli": patch
---

In a folder whose team ran with `cotal up -f` before, `cotal team boot` refused to start its stopped team again, because it read the earlier start as one without a known outcome. It starts the team now, and `--dry-run` no longer reports that start as a blocker. An unsettled boot or an unreadable record still refuses.
