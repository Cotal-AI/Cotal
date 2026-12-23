---
"@cotal-ai/core": patch
"@cotal-ai/workspace": patch
"@cotal-ai/auth": patch
"@cotal-ai/manager": patch
---

When a sleeping agent's presence keeper cannot be shut out, the refused wake or stop says what failed.
Before, it quoted the endpoint registration barrier: a barrier that retries, a gate that stays
frozen, or a delivery daemon to start while that daemon was running and had refused. The registration
barrier's own refusals keep their words.
