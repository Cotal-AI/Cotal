---
"@cotal-ai/manager": patch
"@cotal-ai/connector-claude-code": patch
---

A Claude Code agent that was launched with a permission mode, as Cotal Cloud's launch form does, can now be put to sleep and started again, and is kept after a crash or a restart of its computer. Until now the Manager refused to keep it. `cotal down --preserve-state` still refuses while such an agent runs. An agent whose permission mode you lowered while it ran, for example from Auto to Ask, now comes back in the lower mode after `cotal wake`, after a restart by its Manager and when another Manager resumes it. Until now it came back in the mode of its launch, or in Auto when the launch named none. Agents that already run and were launched with a permission mode have to be launched once more to be kept.
