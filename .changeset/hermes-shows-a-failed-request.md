---
"@cotal-ai/connector-hermes": patch
"cotal-ai": patch
---

A Hermes agent shows why its model provider refuses it. The roster names the cause, such as `auth`, `billing` or `rate_limit`, until the model answers again, and a workflow step whose turn failed this way ends as blocked instead of done. Hermes's own background review of a chat no longer shows the agent as working and no longer ends the step of a workflow that runs meanwhile.
