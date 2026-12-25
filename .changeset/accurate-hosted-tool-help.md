---
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-codex": patch
---

Tool help on a conversation gateway now names the endpoint tools only when the gateway offers them, and a spawn result gives a check that the connection can make. The gateway marks `cotal_connect` as destructive because a new request can replace a pending one, and marks `cotal_docs`, `cotal_spawn` and `cotal_run` as reaching outside the mesh. With Codex's default approval mode, the personal plugin's `cotal_connect` now asks for approval, as `cotal_send` already does.
