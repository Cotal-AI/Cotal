---
"@cotal-ai/core": patch
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/workspace": patch
"@cotal-ai/manager": patch
"cotal-ai": patch
---

Claude Code conversations can be listed and reopened on systems that give every user a private group, such as Ubuntu.

Claude Code makes its project folder writable by the user's group there, and the launch refused every such folder. The Manager now applies the rule it has for other local folders: the user's own private group is accepted, read again for each launch. A folder its group can write is still refused when that group has another member or the folder has an extended access list. So is a folder of another owner, or one that every account can write. A refused launch says why, and for a refused list the Manager's log does. When an agent reopens its own conversation, the file of that conversation still has to be writable only by its user. A crashed agent still comes back only where its runtime can prove that the old run ended.
