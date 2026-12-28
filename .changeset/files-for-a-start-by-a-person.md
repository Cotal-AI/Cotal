---
"@cotal-ai/core": minor
"@cotal-ai/workspace": minor
"@cotal-ai/connector-core": minor
"@cotal-ai/manager": minor
"@cotal-ai/cli": minor
---

An agent that you start with `cotal spawn` gets your own file permission when its persona names no `capabilities`: `artifacts` to send and open files, or `artifacts-read` where you can only open them. The shipped default persona asks for it with the new key `fileAccess: starter`, and an untouched copy of the earlier template is updated. If you hold no file permission, or a Manager cannot read your grant, the agent starts without one. `cotal spawn --no-files` starts an agent without it, except for a start in your terminal on a mesh that runs elsewhere, which refuses the switch. `capabilities: []` always means none. A persona with another list keeps that list. Team files, workflows and agents that already run are unchanged.
