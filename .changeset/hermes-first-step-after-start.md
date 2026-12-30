---
"cotal-ai": patch
"@cotal-ai/connector-hermes": patch
---

A workflow step, or a prompt from the owner, that reaches a Hermes agent while its gateway is still starting stays open until Hermes has worked on it. Hermes puts such a turn aside, reports it as finished, and runs it once it is up. The step ended as `blocked` at that first report, with "Hermes ended the turn without asking its model.", and the agent then did the work with no step to report it to.
