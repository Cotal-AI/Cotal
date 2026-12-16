---
"@cotal-ai/connector-core": minor
"@cotal-ai/web": minor
---

A `cotal_run` call that starts a run now leaves `cotal.runStarted` with `{ toolCallId, runId }` on the calling agent's ordinary event channel, beside the call's result marker. Cotal's own tool results stay off both rails, so this is the only part of the result a reader sees. The emitter recognises the call by tool identity and keeps that across restarts in its event log. The web app shows the run under the call, and the text renderer draws it as a result line.
