---
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/cli": patch
---

A Claude Code agent whose provider refuses with HTTP 402 shows `billing` instead of `failed`. `cotal watch --json` carries each participant's `condition`, so a program that follows it sees at once why an agent is blocked and when it goes on.
