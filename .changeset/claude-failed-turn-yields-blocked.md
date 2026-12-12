---
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-claude-code": patch
---

A Claude Code turn that ends on an error now ends its run turn as blocked with Claude's error, instead of done. Claude reports a failed turn with its `StopFailure` hook, and the connector used to treat it like any other idle, so a workflow task whose model did not exist read as succeeded. `AgentPresence.setStatus` now takes the failure text, and the turn boundary yields `blocked` with that text as its note. The error also comes from `last_assistant_message` when Claude sends no `error_details`, as Claude 2.1.340 does for an unknown model.
