---
"@cotal-ai/core": patch
---

An agent that stops or drops off the mesh while it waits for an approval or an answer no longer shows as waiting for one. Its offline roster row, in `cotal_roster`, `cotal who`, `cotal ps` and the dashboard, used to keep the `approval` or `input` condition with its age, such as `offline (approval for 7m)`, so a caller could keep waiting on a helper that was already gone. The offline record now drops those two conditions. Other conditions, such as `auth`, stay, because they can say why the agent left.
