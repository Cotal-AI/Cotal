---
"cotal-ai": patch
"@cotal-ai/lang": patch
"@cotal-ai/runtime": patch
---

When a workflow run under a Manager ends because the journal refused rows in several branches, the error now names the row that ended the run. On language version 2 it could name another one.
