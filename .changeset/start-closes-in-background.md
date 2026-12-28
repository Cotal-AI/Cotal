---
"@cotal-ai/manager": patch
"@cotal-ai/workspace": patch
---

An agent starts and stops with fewer waits for the broker. The manager no longer waits for its short-lived connections to close, which took two extra round trips for each.
