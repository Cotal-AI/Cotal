---
"@cotal-ai/core": patch
"@cotal-ai/cli": patch
---

Refuse a chat purge of an isolated plugin thread before changing history, labels or saved settings. For reserved chat names, verify that the same legacy routing epoch still applies before each cleanup step.
