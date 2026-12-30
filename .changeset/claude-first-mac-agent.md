---
"cotal-ai": patch
"@cotal-ai/connector-claude-code": patch
---

On a Mac, the first Claude Code agent now starts right after you install Claude Code in the Cotal app and sign in there, as on Linux. Before, it started in a terminal, where Claude Code's own setup waited for answers that Cotal doesn't give. The agent runs without Claude Code's screen, and the app says so. Finish Claude Code's own setup in a terminal to give new agents a screen. You can also choose this mode yourself on a Mac with `--opt seat-mode=structured`.
