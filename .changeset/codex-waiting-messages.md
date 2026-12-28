---
"@cotal-ai/connector-codex": patch
"@cotal-ai/connector-core": patch
---

Messages that arrive while a person's own turn runs in a Codex agent are delivered once, however long that turn takes. The broker sent them again every minute, so an agent that had looked at them with a `cotal_inbox` peek got them after the turn with a high delivery count and the words "an earlier handoff in this session was not confirmed". Every connector now says of such a message that `cotal_inbox` has shown it already.
