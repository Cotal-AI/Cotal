---
"@cotal-ai/auth": patch
---

The access evaluator's source reader names no grant and no rule for a principal that does not hold the access it is asked about. `sourcesAt` returns empty lists unless the principal is among the holders of that action on that object, a test it makes before its own collection of the grants and rules that supply the principal, so a standing grant or a rule is never named for a principal the evaluator refuses, whether a forbid reaches it or the call names an instance nobody registered. No decision, row or credential changes, because both of its callers, the `by` list of a decision and the channel row compile, read it only after the evaluator has allowed the access.
