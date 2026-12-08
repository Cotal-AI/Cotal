---
"@cotal-ai/core": patch
---

Setting up a space that already exists now sends 45 JetStream requests instead of 67. `setupSpaceStreams` no longer repeats the account check before every bucket it opens, and the stream and bucket checks reuse the read they already made instead of reading the same config again. Every check and every reconcile still runs, and a space that is drifted or partly missing ends in the state it ended in before.
