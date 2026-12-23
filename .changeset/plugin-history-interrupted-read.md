---
"@cotal-ai/core": patch
---

Plugin channel history no longer advances past retained posts that a connection interruption prevented the client from receiving. The same reconnect retries an interrupted first replay or recovery without duplicating posts.
