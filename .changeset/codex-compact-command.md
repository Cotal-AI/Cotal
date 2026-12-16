---
"@cotal-ai/connector-codex": minor
---

A managed Codex agent lists and runs Codex's `compact` command, as its own `/compact` does, while no turn runs. The command reads started once Codex marks the turn it compacts in. It is refused with arguments, while a turn or another compaction runs, and while a Codex terminal is attached to the conversation.
