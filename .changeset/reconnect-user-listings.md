---
"@cotal-ai/core": patch
"@cotal-ai/auth": patch
---

Signed-in endpoints can list their current grants after `CotalEndpoint.reconnect()` even when the bearer has not changed.
