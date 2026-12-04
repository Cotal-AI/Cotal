---
"@cotal-ai/core": patch
---

Restore the presence bucket after a broker restart on connections that can create it. Running agents resume their heartbeats without a manual reconnect.
