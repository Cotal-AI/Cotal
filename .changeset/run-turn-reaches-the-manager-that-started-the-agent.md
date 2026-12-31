---
"@cotal-ai/core": patch
"@cotal-ai/runtime": patch
---

A workflow's turn or question reaches its agent in a space with several Managers. When the program named no
placement for the agent, the run looked for the agent's Manager by chance and gave up after 17 tries, so with four
Managers about one question in three failed as "down or unreachable" while the agent was alive. The run now keeps to
the Manager that started the agent, and an error names that Manager.
