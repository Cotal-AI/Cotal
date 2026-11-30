---
"cotal-ai": patch
"@cotal-ai/manager": patch
"@cotal-ai/core": patch
"@cotal-ai/connector-claude-code": patch
---

A hosted Manager can find agent applications installed after Setup, including in a new folder on your account’s PATH. The next status check or agent launch looks again without restarting the background service or Manager. If the account PATH read fails or takes longer than 1.5 seconds, Cotal keeps the last known PATH and explains the failed read when it can’t find an app. A pinned executable on the original service PATH remains usable after a profile change. If the pinned file disappears, or a profile-only pin leaves PATH, Cotal refuses to launch a different copy. For Claude, an explicit status check starts wake setup in the background with the executable the Manager found. Claude stays unavailable until setup succeeds.
