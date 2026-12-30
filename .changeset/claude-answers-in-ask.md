---
"@cotal-ai/connector-claude-code": patch
"cotal-ai": patch
---

A Claude Code agent with a terminal answers you without an approval, also in **Ask** and when Auto isn't available to your account. It waited for somebody to approve `cotal_dm` before it could reply. It can now read, answer and choose what it listens to in Cotal without a prompt, and in **Auto** without Claude Code's own check. Starting or stopping agents, changing personas, running workflows, calling services and sending files still ask, and so do file changes and commands. In **Plan**, an agent with a terminal asks before it answers, as before. One without a terminal doesn't. Your own `ask` and `deny` rules in Claude Code win.
