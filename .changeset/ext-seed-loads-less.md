---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
---

`cotal ext seed` at an unchanged version answers without loading the manager, delivery, workflow, auth, daemon, mcp, docs and renderer surfaces it does not use. Every other `ext` command, and a seed that has work to do, still loads the whole surface first, so `ext add` keeps refusing a name a built-in already holds.
