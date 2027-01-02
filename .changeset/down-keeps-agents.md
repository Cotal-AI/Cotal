---
"@cotal-ai/cli": minor
---

`cotal down --keep-agents` puts every running agent to sleep before it stops the stack. The next `cotal up` in that folder wakes them in their conversations, so a start option can change without losing agents. When an agent is busy or cannot sleep, the command names it and stops nothing. In a space with sign-in it needs the `admin` scope, as an update does. `cotal up --foreground` now also wakes agents that an interrupted update left asleep, once the Manager has the installed version. Ctrl-C or a service stop during that wake wakes no further agent, and the next `cotal up` wakes the rest.
