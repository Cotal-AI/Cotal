---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/auth": patch
"@cotal-ai/delivery": patch
"@cotal-ai/manager": patch
---

`cotal who`, `ps`, `send`, `history`, `whoami`, `stop` and `input` start more than a third faster. They no longer load most of the CLI's other commands, the code that runs the daemons, the workflow engine and the computer service.
