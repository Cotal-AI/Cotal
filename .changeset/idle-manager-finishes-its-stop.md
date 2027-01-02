---
"@cotal-ai/manager": patch
---

A manager started with `--idle-exit` finishes its stop when it holds no agents. Since 0.254.0 it ended with exit code 1 before the stop was complete, and `cotal service status` reported no recorded stop.
