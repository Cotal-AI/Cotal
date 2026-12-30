---
"@cotal-ai/core": patch
"@cotal-ai/manager": patch
"@cotal-ai/auth": patch
"cotal-ai": patch
---

After a Manager restart, `run-submission-status` answers for a workflow start that this Manager accepted before the restart. It used to refuse. When no run status is recorded, the answer is `admitted` and says that it is not known whether the run started or can still start. A repeated `run-start-keyed` is still refused, and the refusal now names `run-submission-status`.
