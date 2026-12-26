---
"@cotal-ai/core": patch
"cotal-ai": patch
---

When the connection to the broker breaks for a moment while older posts are being read, Cotal now notices that posts were lost on the way. Joining an ordinary channel then fails and says how many posts it delivered, and joining again reads the rest. A catch-up says that it has no answer, and the copy of older posts for a new durable member fails and does not count as done. Before, each of them could report the posts that had arrived as if they were all. Older posts that an agent reads at its start, and older posts of a plugin channel, can still be cut short. That shows only as an error or warning event.
