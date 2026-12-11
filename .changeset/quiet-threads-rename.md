---
"@cotal-ai/acp": patch
---

Agent renames between prompts no longer produce a thread-title error in ACP clients. The bridge sends the latest title through the client's thread server during the next prompt.
