---
"@cotal-ai/manager": minor
"@cotal-ai/seat": minor
---

On Linux, the terminal agents of a Manager that runs inside a systemd user service, such as a hosted Manager, now run under a custodian in a scope of their own instead of inside the Manager process. A plain stop of that Manager still stops its agents, as before. Each new terminal seat is launched with the Manager's space and instance id, so it speaks custodian protocol 2. Headless seats still run in the Manager's process. A Manager started anywhere else keeps today's in-process `pty` seats.
