---
"@cotal-ai/core": patch
"cotal-ai": patch
---

When the connection to the broker breaks for a moment while older posts are being read, Cotal now notices that posts were lost on the way. Joining a channel then fails and says how many posts it delivered, and joining again gets the rest. A catch-up says that it has no answer, and the copy of older posts for a new durable member fails and does not count as done. Before, each of them could report the posts that had arrived as if they were all.
