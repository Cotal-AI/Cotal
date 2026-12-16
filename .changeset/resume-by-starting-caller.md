---
"@cotal-ai/manager": patch
"@cotal-ai/auth": patch
---

A hosted workflow run is resumed by the caller that started it. A resume from another caller is refused with the words `run <id> was started by another caller. Resume it from the caller that started it, or start the run again.` A Manager that restarts leaves a run started with `--local` to its starter, who resumes it from a terminal with `cotal run resume <run> --local`. For a signed in user or an agent, the same caller means the same actor and the same lifecycle. For the operator of a static mesh, it means the same actor, because each operator command gets a new lifecycle.
