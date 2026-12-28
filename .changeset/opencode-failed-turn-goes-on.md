---
"@cotal-ai/connector-opencode": patch
---

An OpenCode agent no longer gets the same message again after each failed turn. OpenCode keeps a prompt in its session when the model then fails, so the next turn tells the agent to go on where it stopped. A message is sent again in full only when the session does not hold it. This applies to OpenCode 1.x and 2.x.
