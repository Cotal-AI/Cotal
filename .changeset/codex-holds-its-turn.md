---
"@cotal-ai/connector-codex": patch
"@cotal-ai/connector-core": patch
---

A Codex agent keeps the messages of its running turn. In a turn longer than a minute, the broker delivered each of them again once a minute, and a role request also went to another agent with the same role, so both worked on it.

The messages that a running turn holds no longer use up the room of the agent's inbox. With 200 of them, each new post or mention was dropped as soon as it arrived.
