---
"cotal-ai": patch
---

Stopping the background service now always stops it. It no longer depends on reading which agents are running, on an answer from the service, or on another change that is still running. A service that does not end by itself has its process ended. A confirmed Restart or Remove no longer refuses because the agents could not be read or have changed.
