---
"@cotal-ai/workspace": minor
"@cotal-ai/manager": minor
"@cotal-ai/cli": minor
---

`cotal manager set` changes two more limits of a running Manager and saves them for later starts: `--seat-cap <n|unlimited>`, the live agents it admits for one owner, and `--max-sessions <n>`, the terminals open at a time. Until now the only way was `cotal down` and a new start, which ends the agents. Raising a limit admits the next launch or terminal at once. Lowering it ends no agent and closes no terminal: the next one is refused until enough of them have ended. The Manager now records its session limit in its own folder, so a bare `cotal up` after `cotal down` keeps `--max-sessions` on a stack without a service controller too. The Manager command `set-limits` takes `seatCap` and `maxSessions` and returns both (contract revision 84). A Manager from an older release refuses them, and the command says so.
