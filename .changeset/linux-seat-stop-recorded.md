---
"@cotal-ai/manager": patch
---

A stop of an in-process terminal seat on Linux ends the processes the seat started, not only its launcher. The stop records the launcher and the processes below it, signals each recorded process alone with SIGTERM and then SIGKILL after the grace period, and frees the seat's name only when every recorded process has ended. When some have not ended within the Manager's stop limit, the despawn answers with the count and keeps the name, and a repeated despawn tries again over the same processes. A process whose parent ended earlier is not recorded, so it is not found or signalled.
