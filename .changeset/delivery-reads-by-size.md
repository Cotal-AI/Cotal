---
"@cotal-ai/core": patch
"cotal-ai": patch
---

The delivery service now reads channel posts in smaller batches, as agents do with their waiting messages. This helps keep its connection steady when many large posts arrive at once.
