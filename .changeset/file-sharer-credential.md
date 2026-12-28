---
"@cotal-ai/core": minor
---

A service that gives files to agents can run on a credential that does only that. `openFileSharer` makes one that stores a file, shares it with one agent and ends that share, and the broker refuses it everything else. `closeFileSharer` ends its access at once and for good, and `fileSharerState` says whether it is open. No existing credential changes.
