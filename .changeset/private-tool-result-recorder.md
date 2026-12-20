---
"@cotal-ai/core": patch
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/connector-opencode": patch
---

The event emitter can record the results of `cotal_describe` and `cotal_invoke` into the private
result journal for a holder a consent names (SPEC 13.19). The recorder decides at a call's start,
takes the endpoint, the pinned instance and the operation out of the call's own arguments and then
drops the arguments, and sets the entry's content when the result arrives. A call that started
before a consent's capture frontier gets no entry, even when its result arrives after it. Nothing is
published: the shared event channel still carries the same content-free marker it did before.

Recording is off unless the host asks for it, and is on for the Claude Code transcript path and for
managed and personal OpenCode seats. It stays off for the Claude Code structured stream, Codex,
Hermes, pi and Jcode. With no consent placed, nothing is recorded anywhere. Nothing reads an entry
back yet, so no user-facing behaviour changes with this.

Core gains `ToolResultEnvelope`, its closed schema and `parseToolResultEnvelope`, so the connector
that writes an entry's document and whoever reads one share one definition of it. The registered
wire schemas are unchanged.
