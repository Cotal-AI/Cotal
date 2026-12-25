---
"cotal-ai": minor
"@cotal-ai/connector-claude-code": minor
"@cotal-ai/manager": patch
---

Claude Code agents start on Windows. Cotal used to launch Claude's terminal there and wait for a startup question that Claude draws differently on Windows, so no agent started in a folder that was new to Claude. A managed agent now runs without that terminal, can start in Ask, Auto-approve edits, Auto or Plan, and sends its permission requests to its owner. It starts in a folder you have trusted in Claude Code. For any other folder the launch says what to do. `--opt seat-mode=interactive` keeps the terminal.

A structured Claude Code session, on Linux too, can now start with a prompt, a once task or a copy of an earlier conversation, and takes turns from workflows. On Linux it can also start with a first command. Its permission mode is read from Claude Code each time you look, and a mode Claude Code does not confirm is no longer shown as set. It joins without the wait of about half a minute that it used to add.
