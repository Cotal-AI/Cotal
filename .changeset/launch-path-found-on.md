---
"@cotal-ai/core": patch
"@cotal-ai/connector-core": patch
"@cotal-ai/manager": patch
"@cotal-ai/pi": patch
"@cotal-ai/connector-jcode": patch
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/connector-hermes": patch
"@cotal-ai/connector-opencode": patch
"@cotal-ai/connector-codex": patch
---

An agent app installed in a folder that only your account's PATH reaches runs from the Manager with your account's PATH added after the service's, so the programs it starts by name are found. This covers its agents, model list, command list, seat modes, saved sessions, and the Claude Code setup the Manager runs for it, which can install a plugin. The options a connector receives for a launch and for those reads also carry `resolvedPath`, the PATH its binaries were found on; a connector that ignores it behaves as before.
