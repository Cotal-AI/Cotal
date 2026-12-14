---
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
---

Space registration waits up to 20 seconds per discovery, health or key read, so a rolling restart does not interrupt setup. Each request is sent once. Routine policy refreshes keep their five-second deadline.
