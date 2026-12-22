---
"@cotal-ai/core": patch
---

Recalling a plugin channel from a saved position no longer reports possible loss only because you posted in that channel yourself. The check now covers the position of every post the read fetches, including your own and others it does not return. `dropped: false` means no gap was observed through the last fetched position and gives no assurance beyond it, so a read that returns no messages can now answer `false`. A missing position before a post the read does not return is now reported as possible loss too.
