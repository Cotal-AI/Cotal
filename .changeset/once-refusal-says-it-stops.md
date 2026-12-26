---
"@cotal-ai/connector-core": patch
"@cotal-ai/manager": patch
---

When an agent can't take a `once` task because its startup did not show channels on, the error now says that the agent does not keep running. The `role` parameter of `cotal_spawn` says which roles you can hand on.
