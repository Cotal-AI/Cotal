---
"@cotal-ai/core": patch
---

Recalling a plugin channel from a saved position no longer reports possible loss only because you posted in that channel yourself. The check now covers the position of every post the read fetches, including your own and others it does not return. `dropped: false` means no gap was observed through the last fetched position and gives no assurance beyond it, so a read that returns no messages can now answer `false`. One case that reported no loss before now reports possible loss: the posts you get back run without a gap from your saved position, and a position is missing between them and a later post that is not returned to you, such as your own. Where the returned posts already had a gap, possible loss was reported before too.
