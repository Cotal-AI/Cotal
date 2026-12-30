---
"@cotal-ai/connector-jcode": patch
---

A Jcode agent whose turn the model provider refused is tried again once per planned retry. The queue's own timer often started a turn just before the planned one. The two then came within a quarter of a second, and the eight tries were used up early.
