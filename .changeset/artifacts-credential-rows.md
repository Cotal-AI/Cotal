---
"@cotal-ai/core": patch
"@cotal-ai/workspace": patch
"@cotal-ai/auth": patch
---

A space that serves files no longer keeps the record of every expired serving credential. Each new credential removes up to 32 records of those that expired more than a day ago, and keeps a record as long as the space's account still needs it to forget a revoked key. A restart leaves out credentials that expired more than 23 hours ago, so it takes no longer after months of serving than on the first day.
