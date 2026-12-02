---
"@cotal-ai/workspace": patch
"cotal-ai": patch
---

When a roster connection closes before the broker greeting, report that the broker was unavailable before any manager was asked. Do not retry the read.
