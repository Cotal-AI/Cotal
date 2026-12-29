---
"cotal-ai": patch
"@cotal-ai/connector-codex": patch
---

When a Codex turn fails while the agent's mesh connection is away, a workflow step it carried now ends as `blocked` with the reason, also when Codex restarts or the next turn starts before the connection is back. Until now the step ended as `done`.
