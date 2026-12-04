---
"@cotal-ai/core": patch
---

Stopping an endpoint now closes its connection even when deleting a membership watch consumer fails. The shutdown still reports the cleanup error.
