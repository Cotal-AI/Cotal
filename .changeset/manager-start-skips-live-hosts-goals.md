---
"@cotal-ai/manager": patch
---

A Manager in a space shared with other hosts now starts without visiting the goals those hosts are still running. Before it reports up it used to read the status of every goal in the space, one at a time, so a slow link made the start take many attempts. It now asks once whether each other host still holds its liveness lease and leaves a live host's goals alone, and it still settles every goal its own dead predecessor accepted. If the lease cannot be read, that host's goals are examined one by one as before.
