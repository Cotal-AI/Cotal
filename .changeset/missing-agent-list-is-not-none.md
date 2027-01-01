---
"cotal-ai": patch
---

`cotal daemon stop` and the app's Stop, Restart and Remove no longer take a background service that is changing to another version for one without running agents. They say that the running agents could not be read, and `cotal daemon stop` asks before it stops anything. `cotal daemon status` says that the agents were not listed.
