---
"cotal-ai": patch
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/connector-codex": patch
"@cotal-ai/connector-core": patch
---

On Windows, Cotal now works with a Claude Code or Codex installed through npm or pnpm. Those installs put a command file on PATH that Cotal could not start, so "Set up chats" and `cotal setup` reported the app as unavailable, the model list could not be read, and Codex agents could not start. Cotal now runs the program behind the command file.
