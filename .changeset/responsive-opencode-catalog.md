---
"@cotal-ai/connector-opencode": patch
"@cotal-ai/manager": patch
---

The Manager stays responsive when OpenCode stalls while listing models. The connector bounds the version check and the 1.x catalog command, stops the timed-out child, and reports the catalog as unreadable.
