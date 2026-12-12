---
"@cotal-ai/connector-claude-code": patch
---

A Claude Code conversation in an app that stops idle sessions, such as Orca or T3 Code, now stays held while it has a Cotal connection or a request waiting for approval, with no turn spent on it. The plugin used to ask Claude to start a silent hold as a background command, ask it again every 110 minutes, and keep a turn from ending until it did; when Claude did not, the app stopped the session and the connection ended. The plugin's hooks module now starts the hold itself when the connection opens or the request is left pending, and before Claude Code's 2-hour limit for a background command it starts the next hold and stops the current one. It stops the hold with Claude Code's task stop, which shows Claude nothing, when the conversation disconnects, the session ends, or the request is decided; a background command that ended by itself would start a turn. Claude is told nothing about it, and the Stop hook no longer blocks a turn for it.
