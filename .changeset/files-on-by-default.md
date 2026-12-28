---
"@cotal-ai/core": minor
"@cotal-ai/manager": minor
"@cotal-ai/connector-core": minor
"@cotal-ai/connector-claude-code": minor
---

A helper that an agent starts with `cotal_spawn` gets the file permission of the agent that starts it when its persona names no `capabilities`: `artifacts` to send and open files, or `artifacts-read` where the agent can only open them. Before, it got none unless the persona listed it. A persona with a list gets what the list names, and `capabilities: []` gets nothing. The Manager checks what the starting agent holds. Which files a helper can send or open still depends on its channels. Saving a persona with `capabilities: []` now keeps the empty list. `cotal spawn`, manifests, workflows and agents that already run are unchanged.
