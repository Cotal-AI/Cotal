---
"@cotal-ai/workspace": minor
"@cotal-ai/manager": minor
"@cotal-ai/cli": minor
---

`cotal manager set --seat-cap <n|unlimited>` changes how many live agents a running Manager admits for one owner, and saves the value for later starts. Until now the only way was `cotal down` and a new start, which ends the agents. Raising the cap admits the next launch at once. Lowering it ends no agent: an owner at or above the cap starts no new one until one of theirs stops. The Manager command `set-limits` takes `seatCap` and returns it (contract revision 84). A Manager from an older release refuses it, and the command says so. The session limit `--max-sessions` still needs a new start.
