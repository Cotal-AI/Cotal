---
"cotal-ai": minor
"@cotal-ai/cli": patch
"@cotal-ai/workspace": minor
---

You can now choose in the app whether Claude Code may run on this computer with Full access and without a terminal. Settings has a **Full access** row with **Review and allow**, **Never allow** and **Reset to Not decided**. Allowing it shows the whole warning first and takes a yes in the app's own window. It is the same choice as `cotal host full-access`, kept in the usual Cotal folder. A command or a Manager that uses another folder has a choice of its own there.

When an agent isn't started because of this choice, the message now also names the app's Settings. A Manager that uses another folder than the app names only the command.
