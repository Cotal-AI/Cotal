---
"@cotal-ai/manager": patch
---

A sleeping Codex agent woken after its Manager restarted now continues the same conversation instead of starting a new one. A restarted Manager does not keep the path of the saved conversation, and it looked for the conversation only where Pi saves them, so every Codex wake after a restart reported a fresh conversation. It now asks Codex to reopen the recorded thread by its ID in the agent's own Codex home and reports the same conversation only once the woken agent confirms that thread. When Codex cannot reopen it, the wake refuses, no new conversation starts, and the agent stays asleep with its messages kept.
