---
"cotal-ai": patch
"@cotal-ai/workspace": patch
"@cotal-ai/connector-claude-code": patch
---

A sleeping Claude Code agent starts again on a computer whose `/etc/nsswitch.conf` also names a directory service such as `sss`, for example an Ubuntu desktop. Claude Code creates its project folder writable by the group there, and Cotal refused to reopen the conversation because it could not be sure that it saw every account. Cotal now accepts that folder when a folder above it, such as `~/.claude/projects` with mode 0700, keeps every other account out. Where it still refuses, the message begins with the `chmod g-w` command that helps.
