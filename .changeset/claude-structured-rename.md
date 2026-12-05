---
"@cotal-ai/connector-claude-code": patch
---

A structured Claude Code seat offers Rename on its own session in Sessions. The connector sends Claude Code's `rename_session` for that session id, which Claude Code refuses once the seat has moved to another session, and reports the rename applied when the session's transcript shows the new name. Sessions still lists Claude sessions without their native titles.
