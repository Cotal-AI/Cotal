---
"@cotal-ai/auth": patch
---

`grantManagedActor` again saves an ordinary pinned managed grant edit that adds and removes rights
when the starter authorizes the resulting row. Versions 0.245.0 and 0.246.0 refused such an edit.
If the starter check refuses the addition, the stored grant stays unchanged.
An edit pinned to the current grant of the same lifecycle and starter keeps a stored
`eventPayloads: false` when the field is omitted.
