---
"@cotal-ai/manager": patch
---

When a Manager ends an agent of a space whose sign-in service runs on the same computer, it now revokes only that agent's own access. It revoked by name, so a late repeat, or a start that was refused, could take the access of another agent with the same name.
