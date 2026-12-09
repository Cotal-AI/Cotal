---
"@cotal-ai/core": patch
---

Read one channel's history across a slow link without losing the read's consumer. `channelHistoryPage` created each step's consumer with a 250 ms inactive threshold, then spent a round trip looking it up before its first pull. On a link with a round trip of a few hundred milliseconds the broker could reap the consumer first, and `cotal history` failed with "consumer not found" or timed out, on a channel of any size. The read now binds the consumer from its create's reply, and sets the threshold to twice the link's measured round trip, from 250 ms to 5 s.
