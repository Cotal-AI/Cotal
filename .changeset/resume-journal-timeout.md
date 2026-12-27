---
"@cotal-ai/core": patch
"@cotal-ai/manager": patch
"@cotal-ai/runtime": patch
---

Workflow resume now releases the attempt if it times out reading the journal to diagnose a missing run record or to restore pauses or migrated seats. If the broker recorded and acknowledged activation before the Manager's wait ended, the Manager reports that activation even when the attempt's status remains unconfirmed.
