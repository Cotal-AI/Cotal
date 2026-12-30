---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/connector-claude-code": patch
---

After an automatic update, Claude Code could keep loading the old Cotal plugin when the update did not find Claude Code, for example
because only your login shell knows its folder. The background service now looks again about a minute after it starts and once a day, and
brings an old copy up to date. The same goes for Hermes, OpenCode and Pi. Start a new conversation to use the new copy.
