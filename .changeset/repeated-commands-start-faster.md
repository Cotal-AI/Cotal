---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/auth": patch
"@cotal-ai/delivery": patch
"@cotal-ai/manager": patch
---

`cotal who`, `ps`, `send`, `history`, `whoami`, `stop` and `input` start about a third faster. They no longer load the code of the other commands, the daemons, the workflow engine and the computer service.
