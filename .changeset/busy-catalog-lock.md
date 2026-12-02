---
"@cotal-ai/auth": patch
---

Retry once when a busy filesystem prevents catalog lock acquisition. If it remains busy, report that catalog preparation could not begin, instead of an unknown command outcome.
