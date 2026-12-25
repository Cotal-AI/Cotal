---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/auth": patch
"@cotal-ai/delivery": patch
"@cotal-ai/manager": patch
---

`cotal who`, `ps`, `send`, `history`, `whoami`, `stop` and `input` start more than a third faster. They no longer load most of the CLI's other commands, the Manager, the delivery and feedback servers, the workflow engine or the computer service. With an installed extension that adds a command of its own, such as `linear`, they load all of these as before.
