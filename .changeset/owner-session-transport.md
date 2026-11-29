---
"@cotal-ai/workspace": patch
"@cotal-ai/acp": patch
---

Opening an agent in an ACP client with `/open` or a session import now shows its earlier messages even when its tool inputs and results cannot be read; the thread shows those tool calls by name and status and says why. Before, the whole replay failed. The space reads `cotal acp` uses now live in `@cotal-ai/workspace/owner-session`, so other clients can open a space as the owner of its agents without importing the ACP package, and a launch through it can pass connector launch options.
