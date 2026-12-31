---
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/connector-jcode": patch
"@cotal-ai/connector-opencode": patch
---

A workflow step stays open while its agent's own background work still runs. A Claude Code, OpenCode 2 or Jcode agent that started its tests in the background and ended its turn had the step recorded as `done` at once, and the run could finish and stop the agent before the tests did. The step now ends with the turn that follows that work, or with `cotal_yield`. The agent is asked once whether the step waits for it, and a development server it means to leave running is released with that answer. If the agent leaves the question, the step's deadline ends it.
