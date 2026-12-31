---
"cotal-ai": patch
"@cotal-ai/connector-claude-code": patch
---

When a Claude Code conversation can't be sent to a manager because that manager has no sign-in for it, the message now also names the `spawn.env` setting. Without that setting, a manager started by `cotal up` never gets the variable the message asks for.
