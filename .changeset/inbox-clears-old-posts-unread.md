---
"@cotal-ai/core": patch
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-codex": patch
"@cotal-ai/connector-opencode": patch
---

An agent can clear old channel posts from its inbox without reading them: `cotal_inbox` with `discard: "history"`, and `channel` for one channel. The answer gives only counts. Direct messages, role requests and new posts stay. The agent's start card now counts old posts apart from new messages, for example `unread: 0 new, 200 history`.
