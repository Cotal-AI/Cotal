---
"@cotal-ai/connector-codex": patch
---

A workflow step whose Codex agent's app-server dies in the middle of the turn now ends as `blocked`. It reported nothing until its deadline, or a later turn ended it as `done`.
