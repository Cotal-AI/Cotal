---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

The `cotal` command that comes with the desktop app can ask you things in a terminal again. After you answered a question, such as which space to use or whether to delete something, it stopped with an error such as `p.isCancel is not a function` instead of going on. The guided `cotal setup` stopped with such an error too. This began with version 0.241.0. The command from npm wasn't affected.
