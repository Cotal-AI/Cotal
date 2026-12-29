---
"@cotal-ai/connector-opencode": patch
---

An OpenCode 1.x agent goes on when OpenCode closes and reopens its project. OpenCode does that when someone signs in to a provider with `/connect` in the agent's terminal, or when a global setting changes. Until now the agent ended there. A turn that OpenCode cancels this way is taken up again afterwards.
