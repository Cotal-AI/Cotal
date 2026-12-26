---
"@cotal-ai/workspace": patch
---

Add Windows work closure primitives that can stop an agent run and verify that its local child processes ended. The launcher admits the command only after a flushed run record exists, and a separate keeper retains the Windows job for recovery.
