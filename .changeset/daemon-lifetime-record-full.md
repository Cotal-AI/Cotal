---
"cotal-ai": patch
---

Report a full disk or quota when the daemon cannot save its startup record. Preserve the previous record if no bytes were written and release the lifetime lock so startup can be retried.
