---
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/connector-core": patch
---

A Claude Code agent no longer gets an empty turn for messages it has already read. A message that arrives during a turn queues a wake for the next one, and the agent can read the message before that. The wake now starts no turn when nothing is waiting any more. When `cotal_inbox` finds nothing unread, it also names the messages its last read returned.
