---
"@cotal-ai/acp": patch
---

An ACP thread that runs an agent's own command, such as Jcode's `/compact` or `/rewind`, now says what the command answered before the prompt ends. The bridge reads the answer from `sent-item`, the copy the agent keeps for its owner, waits up to 3 s for a command that answers a moment late, and says how much is shown when the agent cut it. A skill runs a turn of its own and is not asked. An agent that keeps no read-back copy is never asked.
