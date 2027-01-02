---
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/core": patch
"@cotal-ai/seat": patch
---

A managed interactive Claude Code agent now starts in a folder that brings its own permissions under a parent folder you already trusted. Claude Code asks about such a folder again, with "No, continue without its permissions" selected, and Cotal did not know that screen, so the launch failed after 15 seconds. When Claude Code asks to trust a whole repository or your home folder instead, the launch still fails, and its error now names the question to answer.
