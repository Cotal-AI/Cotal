---
"cotal-ai": patch
"@cotal-ai/manager": patch
"@cotal-ai/workspace": patch
---

A Manager can still start agents after Cotal was updated more than once while it ran. The files of its version were removed after the second update when it had not started an agent yet, and `cotal spawn` then failed with "no such file or directory". They now stay until the Manager ends. A Manager that was started by an earlier version of Cotal needs one restart: `cotal down`, then `cotal up`.
