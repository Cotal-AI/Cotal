---
"@cotal-ai/seat": minor
"@cotal-ai/manager": minor
---

When a hosted Manager cannot tell whether it runs inside a systemd user service, it now refuses a new terminal seat with the reason instead of quietly starting it inside the Manager, where the next stop would end it. The Manager still starts and keeps serving its existing seats, and it logs one line at start. A Manager that is not a supervised hosted unit keeps today's in-process seats. `classifyUserService` and `userServiceTopology` answer `inside`, `outside` or `unknown`, and an unreadable cgroup file, cgroup v1 or a hybrid hierarchy is `unknown`, never `outside`.
