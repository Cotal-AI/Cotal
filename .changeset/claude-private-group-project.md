---
"@cotal-ai/connector-claude-code": patch
---

Saved sessions and live forks of a Claude Code seat now work on hosts where each user has a private group and the default umask is 002. A group-writable Claude project folder is accepted only when it belongs to the host user, its group is that user's primary group, the group lists no members, no other account uses it as a primary group, accounts come only from local files, and others cannot write it. Every other group-writable folder is still refused.
