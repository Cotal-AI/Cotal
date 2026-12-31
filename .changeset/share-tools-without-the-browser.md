---
"@cotal-ai/connector-claude-code": patch
"cotal-ai": patch
---

A Claude Code agent started with `--share-tools none`, or with named servers only, no longer gets the Claude in Chrome tools when you turned those on by default in Claude Code. `--opt chrome=` gives them to that agent.
