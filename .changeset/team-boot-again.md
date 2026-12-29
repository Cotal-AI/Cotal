---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

`cotal team boot` starts a team again that it started before. Stop the stack with `cotal down`, then boot the same file. Before, every way to start that team in the same project was refused, and `cotal up` started the stack without its agents. When the team file or a persona changed since the last boot, the command says so and asks, or takes `--yes`. It still refuses after a stop that left an agent running or asleep, and says how to end it. Agents that an earlier version started in cmux, Orca or Herdr, and agents in a runtime that keeps no record of their process, can stay open in their own tabs. For those it names the tabs to close and asks each time.
