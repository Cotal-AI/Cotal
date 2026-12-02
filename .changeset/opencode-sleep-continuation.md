---
"@cotal-ai/connector-opencode": patch
---

Support exact-session sleep continuation for the OpenCode connector: a continued or reopened launch reopens the seat's recorded OpenCode session by id (never creating a stand-in), writes a per-lifecycle session-state file next to the workspace, and serves the authenticated `session`, `quiesce` and `unquiesce` control operations from the live plugin. Quiesce refuses a shutting-down seat first, answers an already-quiesced seat read-only, refuses while a turn, batch, command, ask or boot prompt is in flight, and persists the session state before raising the gate so a failed write leaves the gate down.
