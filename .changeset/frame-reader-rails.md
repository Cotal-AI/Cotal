---
"@cotal-ai/workspace": patch
---

The ACP bridge's frame reader keeps each rail's own events: tool arguments and results are read only from the payload rail, and any other event only from the event channel.
