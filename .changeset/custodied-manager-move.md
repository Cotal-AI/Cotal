---
"cotal-ai": patch
"@cotal-ai/manager": patch
"@cotal-ai/runtime": patch
"@cotal-ai/core": patch
"@cotal-ai/lang": patch
---

A hosted Manager that holds custodied seats or sleeping seats moves onto an updated runtime together with its active workflows, without ending a seat or losing workflow progress.

The machine daemon checks the replacement's installed entry and its sign-in before it releases anything. Custodied seats are released to the replacement, which adopts them and retries in the background. An active workflow is handed over between two effects and resumes on the replacement at its next step.
