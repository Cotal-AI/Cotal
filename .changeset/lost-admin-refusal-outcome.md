---
"@cotal-ai/manager": patch
---

An operator whose admin right was removed gets a clear refusal for a command on another owner's agent.
The Manager now says that the command did not run. Until now that refusal left it open, so a caller read
it as an unknown outcome.
