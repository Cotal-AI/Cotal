---
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-opencode": patch
---

An OpenCode 1.x agent goes on when OpenCode closes and reopens its project. OpenCode does that when someone signs in to a provider with `/connect` in the agent's terminal, or when a global setting changes. Until now the agent ended there. OpenCode cancels a turn that was running. The agent reports that turn as failed and goes on with its messages afterwards. A turn that a person or the agent's first prompt started is not repeated.
