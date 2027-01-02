---
"@cotal-ai/cli": patch
---

`cotal up --foreground --root <folder>` ends with its usual exit code again when the folder was moved or deleted while the stack ran: 130 or 143 after a stop signal, 0 after `cotal down`. Since 0.252.0 the stack was stopped, but the command then ended with a refusal about `--root` and exit code 2.
