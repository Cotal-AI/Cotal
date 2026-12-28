---
"@cotal-ai/connector-codex": patch
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-jcode": patch
---

A Codex agent no longer gets the same message a second time after a turn that failed or whose app-server died. Codex keeps the words of such a turn in its thread, so the next turn tells the agent to go on where it stopped. A message is sent again in full only when the thread does not hold it.
