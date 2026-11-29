---
"@cotal-ai/cli": patch
"cotal-ai": patch
---

When a local stack Manager is suspended, `ps` and `ps --slots` now suggest resuming it instead of force-killing it. Both reads still report that the Manager did not answer.
