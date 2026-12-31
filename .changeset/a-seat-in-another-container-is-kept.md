---
"@cotal-ai/seat": patch
"@cotal-ai/manager": patch
---

Containers that share the seats folder no longer take each other's agents for ended. A Linux seat's record
names its processes by number, and each container counts its own, so `cotal manager seats --drain` in one
container removed the record of an agent that still ran in another one, and a Manager could retire such an
agent when it started. Cotal now asks the seat's socket first, and keeps the seat while its custodian answers.
