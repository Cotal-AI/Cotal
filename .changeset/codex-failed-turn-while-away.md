---
"cotal-ai": patch
"@cotal-ai/connector-codex": patch
"@cotal-ai/connector-core": patch
---

When a Codex turn that carried a workflow step ends while the agent's mesh connection is away, the step now ends with that turn: `done`, or `blocked` with the reason. Until now a restart of Codex or the next turn could replace that end before the connection was back, so a failed step ended as `done`, or a finished one with the next turn's failure.
