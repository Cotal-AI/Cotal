---
"cotal-ai": patch
"@cotal-ai/auth": patch
---

Hosts can now give a person more access without ending the channel tag edits of the agents that person started. `widenInteractiveGrant` from `@cotal-ai/auth` keeps the grant's identity and refuses anything that also takes access away.
