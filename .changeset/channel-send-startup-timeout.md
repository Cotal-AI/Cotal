---
"@cotal-ai/cli": patch
---

Report a timed-out one-shot channel sender discovery read as `TARGET_UNAVAILABLE`. The refusal occurs before publishing, so the command no longer reports an unknown send outcome for this timeout.
