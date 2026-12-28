---
"@cotal-ai/connector-hermes": patch
"cotal-ai": patch
---

A Hermes agent shows why its model provider refuses it. The roster names the cause, such as `auth`, `billing` or `rate_limit`, until the model answers again, and a workflow step whose turn failed this way ends as blocked instead of done.
