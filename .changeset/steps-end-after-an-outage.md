---
"cotal-ai": patch
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-codex": patch
"@cotal-ai/connector-opencode": patch
"@cotal-ai/pi": patch
---

A workflow step that an agent finishes while its mesh connection is away now ends once the connection is back, with its own result: `done`, `blocked` with the reason, or what the agent yielded itself. Until now that result was sent once and then dropped. The step stayed open until its deadline or took the result of the agent's next turn, and the roster went on showing the agent as working.
