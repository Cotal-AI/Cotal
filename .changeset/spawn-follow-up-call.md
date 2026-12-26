---
"@cotal-ai/connector-core": patch
---

When the outcome of a `cotal_spawn` is not known yet, its answer now gives the agent only the tool call that reads the outcome. Before, it also told the agent to inspect `'ps'/'inspect'`, which reads like a command line, and for an accepted spawn it did not write out the call.
