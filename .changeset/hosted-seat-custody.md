---
"@cotal-ai/workspace": minor
"@cotal-ai/seat": minor
"@cotal-ai/manager": patch
"@cotal-ai/cli": patch
"cotal-ai": patch
---

A Manager the machine daemon runs as its own service unit on Linux starts its terminal agents under custodians outside its own process. Each agent runs under a custodian in a systemd user scope of its own. An agent that cannot be held that way runs in the Manager's process as before, and `cotal manager seats` and `cotal doctor auth` now list every agent a Manager's next stop ends. `@cotal-ai/workspace/control` exports `seatsOutsideCustodyLines` and `readLocalManagerStatuses`, and `launchSeat` in `@cotal-ai/seat` takes a `wrapper` for the program that starts the custodian.
