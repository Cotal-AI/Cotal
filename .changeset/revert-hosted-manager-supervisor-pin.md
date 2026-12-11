---
"cotal-ai": patch
---

Take back the 0.203.2 change that pinned a Linux hosted Manager to the background service process running it. After an update over a running service, the hosted Manager could stay at `starting` instead of answering. This release restores the 0.203.1 behaviour.
