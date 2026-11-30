---
"@cotal-ai/workspace": patch
---

`@cotal-ai/workspace/owner-session`'s frame history no longer places a payload frame before an event frame whose thread or run it contradicts, even when the two share an epoch and sequence. Such a frame belongs to no tool call the thread shows, and is left out.
