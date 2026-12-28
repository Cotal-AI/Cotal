---
"@cotal-ai/core": patch
"@cotal-ai/workspace": patch
"@cotal-ai/auth": patch
---

A space that serves files no longer keeps the record of every expired serving credential. Each new credential removes the records of those that expired more than a day ago, so a restart of a space that has served for months takes no longer than on its first day.
