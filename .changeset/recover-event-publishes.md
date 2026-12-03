---
"@cotal-ai/connector-core": patch
---

Retry connector event publishes after a temporary failure when another thread has advanced the shared event channel, and keep a damaged thread log from blocking new threads.
