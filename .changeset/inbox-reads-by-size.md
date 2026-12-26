---
"@cotal-ai/core": patch
"cotal-ai": patch
---

Agents now read waiting messages in smaller batches. This helps them start reliably on slower connections when many messages are waiting. A message too large for a batch is read on its own.
