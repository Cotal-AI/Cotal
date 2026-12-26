---
"@cotal-ai/manager": patch
---

`cotal down --preserve-state` keeps the agents that a manager is bringing back after a crash. When a manager starts after a crash, it brings back the agents the crashed one left, one after another. A preserving stop that began during this retired the agents whose turn had not come, and it left one whose process was starting running and unsaved. The stop now waits until each of them has had its turn, then saves and stops them. If the manager is stopped or fails before that, it refuses the waiting stop. A stop that begins after such a failure saves only the agents this manager has, as before.
