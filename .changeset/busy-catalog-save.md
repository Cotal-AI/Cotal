---
"@cotal-ai/auth": patch
---

Retry a busy local catalog cache save once without repeating the provider request or registry update. If the file remains busy, report the failed save instead of an unknown command outcome.
