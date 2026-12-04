---
"@cotal-ai/core": patch
---

Live connection eviction reports the scan as incomplete when the broker returns a connection-list error or omits the connection list. Those replies can no longer verify that a principal is gone.
