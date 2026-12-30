---
"@cotal-ai/connector-core": minor
"@cotal-ai/connector-claude-code": minor
"@cotal-ai/manager": minor
"cotal-ai": minor
---

`cotal sleep` refuses while a Claude Code agent has a command running in the background, or a wake-up scheduled that sleep would lose. Before, the agent slept and that work was lost without a word. `cotal sleep <name> --now` still puts it to sleep.

The Manager command `sleep` takes `check: true` and answers whether the agent could sleep now, without changing it.
