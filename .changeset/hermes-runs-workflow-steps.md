---
"cotal-ai": patch
"@cotal-ai/connector-hermes": patch
"@cotal-ai/connector-core": patch
---

A Hermes agent now gets its workflow steps. Each step runs in the agent's operator chat and ends with that turn: `done` when the turn succeeded, or `blocked` with the reason. Until now the model never saw a step, and the step ended at its deadline.

A Hermes agent is shown as idle once none of its chats has a turn in progress. The end of one chat's turn used to show it as idle while another chat was still working. A gateway reconnect or a newly started chat can still show it as idle for a moment.
