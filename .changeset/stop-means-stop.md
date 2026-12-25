---
"cotal-ai": patch
---

Stopping the background service now always stops it. It no longer depends on reading which agents are running, on an answer from the service, or on another change that is still running. A service that does not end by itself has its process ended. If the agents of a space may still be running, or automatic start may still be on, the app and `cotal daemon stop` say so. A confirmed Restart or Remove no longer refuses because the agents could not be read or have changed.
