---
"@cotal-ai/connector-core": minor
"@cotal-ai/connector-claude-code": minor
"@cotal-ai/connector-codex": minor
"@cotal-ai/connector-hermes": minor
"@cotal-ai/connector-jcode": minor
"@cotal-ai/connector-opencode": minor
"@cotal-ai/pi": minor
---

`cotal_connection_status` reports `eventChannelIssue` while the publisher of a conversation's activity is down: since when, and why, with a long reason cut at 300 characters. A publisher that could not be set up, and a structured Claude Code seat's, are not reported there yet. A saved event state that startup refuses stays in `connectionIssue`. Before, the status said `ready` with no sign of it. The Jcode connector log and the Codex `host.log` no longer grow without limit. At 1 MiB a log moves to the same name with `.1` added and a new one starts.
