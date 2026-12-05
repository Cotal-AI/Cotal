---
"@cotal-ai/connector-codex": minor
"@cotal-ai/core": minor
"@cotal-ai/manager": minor
---

Codex saved sessions. On Linux, the saved-session launch picker lists up to 16 recent interactive Codex conversations from the operator's own Codex home that were recorded for the exact launch directory. Each row is titled "Codex session" with its date. A selection forks the conversation through the same approved path as a live fork, after reading it again and checking that its store and revision are unchanged. A raw thread id is still refused. The Manager now lists saved sessions for a connector that takes only approved sources (`supportsSnapshotFork`) as well as one that sets `supportsResume`.
