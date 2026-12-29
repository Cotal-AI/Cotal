---
"cotal-ai": patch
"@cotal-ai/auth": patch
---

Hosts can now repair a person's saved grant that can't pass on channel tag edits to the agents that person starts, for example after a crash or a restore. `confirmGrantOccurrence` from `@cotal-ai/auth` writes the same grant again when that is needed and changes no access. `widenInteractiveGrant` now stops with an error when it can't read what it has to keep, instead of telling the host to start over. Changing a grant and revoking it now also work when the old record of the grant can't be removed.
