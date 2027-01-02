---
"cotal-ai": patch
"@cotal-ai/workspace": patch
---

Two Cotal homes of one account can share an installation without removing each other's files. When one home's background service cleaned up old versions, it only knew its own programs, so it could remove the version that the other home's services and agents were running from. Every program and every agent now records beside the versions that it runs, and a version stays until all of them have ended. Versions from before this release don't keep such a record, so they stay, and the service's log says so.
