---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

`cotal team boot` starts a team again that it started before. Stop the stack with `cotal down`, then boot the same file. Before, every way to start that team in the same project was refused, and `cotal up` started the stack without its agents. When the team file or a persona changed since the last boot, the command says so and asks, or takes `--yes`. It still refuses after a stop that left an agent running or asleep, and says how to end it. A stop can leave agents in cmux, Orca or Herdr open in their own tabs, so for those it names the tabs to close and asks each time.
