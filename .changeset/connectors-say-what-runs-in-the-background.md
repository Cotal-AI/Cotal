---
"@cotal-ai/connector-codex": patch
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-hermes": patch
"@cotal-ai/connector-jcode": patch
"@cotal-ai/connector-opencode": patch
"@cotal-ai/manager": patch
"@cotal-ai/pi": patch
"cotal-ai": patch
---

Codex, OpenCode, Pi, Hermes and Jcode agents now report work that goes on after a turn, as Claude Code agents did. `cotal sleep` refuses while a background command or subagent runs, and `--now` still puts the agent to sleep and ends that work. Codex, OpenCode, Pi and Hermes agents with nothing in the background no longer keep a Manager of the background service on its old version.
