---
"cotal-ai": patch
"@cotal-ai/lang": patch
"@cotal-ai/runtime": patch
---

When the journal refuses more than one row before a workflow run under a Manager ends, the error now names the row that ended the run and carries that refusal's own cause. On language version 2 it could name another one.
