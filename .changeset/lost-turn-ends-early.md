---
"@cotal-ai/core": patch
"@cotal-ai/manager": patch
"@cotal-ai/runtime": patch
---

A workflow's `turn` ends as the catchable L4002 when its agent's process dies. Since 0.239.0 the Manager keeps such an agent asleep, so the run saw it as present and waited for the whole deadline of the turn. Now the run asks the Manager that accepted the turn. It ends the turn once that Manager reports the end of the process and no answer is being saved. The same applies to `cotal sleep --now`. Ordinary sleep still leaves the turn its deadline, and so does an agent that was woken before the run asked.
