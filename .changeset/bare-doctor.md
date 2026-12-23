---
"@cotal-ai/cli": patch
---

`cotal doctor` on its own now runs the read-only credential check, the same as `cotal doctor auth`. It used to refuse and ask for the word `auth`. A repair still has to be asked for with `cotal doctor auth --fix`.
