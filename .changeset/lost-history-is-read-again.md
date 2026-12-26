---
"@cotal-ai/core": patch
"cotal-ai": patch
---

When the connection to the broker breaks for a moment while older posts are being read, the posts that were on their way are read again. Before, they were lost, and a join, a catch-up or the copy of older posts for a new durable member could report the posts that had arrived as if they were all. When reading again doesn't bring them either, the join fails and says how many posts it delivered, a catch-up says that it has no answer, and the copy fails and does not count as done. At an agent's start, and for older posts of a plugin channel, that shows only as an error or warning event.
