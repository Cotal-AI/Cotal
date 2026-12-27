---
"cotal-ai": patch
---

`cotal update` no longer starts the background service itself when that service restarts just as the update begins to wait for it. The service's own restart is enough.
