---
"@cotal-ai/connector-claude-code": patch
---

A command run on a Claude Code conversation now returns what it printed. The connector's hooks module took the text Claude Code gave it for a command such as `/context` and dropped it, so the command read `started` and its output stayed empty for the owner. The text is now the command's output, up to 65,536 characters. A command that starts a turn or opens a panel prints nothing and has no output, as before. Claude Code draws `/context` as a panel and hands the module no text for it, so an argument-free `/context` now answers with the session's context and cost totals, in the words a structured session already used.
