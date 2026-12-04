---
"@cotal-ai/manager": patch
---

The manager preserves interrupted-run recovery notes when a filesystem error prevents it from reading them. It logs the error and continues startup.
