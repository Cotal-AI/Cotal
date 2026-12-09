---
"@cotal-ai/connector-core": patch
---

Agents are now told to hand work that someone needs to see, steer or pick up later to a Cotal peer, and to keep private subagents for scratch work inside their own turn. The `cotal_spawn` description and the briefing replace the old "use a subagent only for a self-contained job" sentences with one delegation paragraph. A session without `cotal_spawn` or `cotal_run` still reads the sentences that name neither tool, including the one that tells it to say what is missing.
