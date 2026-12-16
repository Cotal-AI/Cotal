---
"@cotal-ai/connector-claude-code": patch
---

Structured Claude Code seats now start on Claude Code 2.1.332 or later, when the session protocol matches. A version below 2.1.332, or an initialization that fails a check, is refused and the message names which check failed.
