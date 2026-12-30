---
"@cotal-ai/manager": patch
"@cotal-ai/runtime": patch
---

A workflow turn that arrives while an agent is falling asleep keeps the agent awake, and the agent takes it. Before, the turn was accepted and waited unseen until its deadline or the next wake. The Manager now refuses a turn to an agent that is asleep or stopping for a sleep, with the same words that a workflow gives, and the workflow step fails with `L4030`.
