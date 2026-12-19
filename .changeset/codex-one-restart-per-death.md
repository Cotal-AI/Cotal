---
"@cotal-ai/connector-codex": patch
---

A Codex app-server that dies now costs one restart, not two. Node reports a child's death twice, as `exit` and then as `close`, and the second report was settling a child the driver had already replaced. The restart budget counted one death as two crashes and launched a third app-server, so a seat could exhaust its three restarts after a single failure.
