---
"@cotal-ai/connector-codex": patch
---

In a turn that a person started, a Codex agent can take the messages that wait: `cotal_inbox` without `peek` returns them and clears the ones it returned. Until now it could only peek at them, so messages it had already dealt with came again after the turn.
