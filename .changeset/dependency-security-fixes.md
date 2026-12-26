---
"cotal-ai": patch
"@cotal-ai/acp": patch
"@cotal-ai/cli": patch
"@cotal-ai/connector-claude-code": patch
"@cotal-ai/connector-codex": patch
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-hermes": patch
"@cotal-ai/connector-jcode": patch
"@cotal-ai/linear": patch
"@cotal-ai/manager": patch
"@cotal-ai/pi": patch
"@cotal-ai/workspace": patch
---

Takes in the published security fixes of the npm packages Cotal uses: MCP SDK 1.32.3, `zod` 4.6.7, `ws` 8.23.4 and `semver` 7.8.6. In Claude Code and Codex, arguments that don't fit the input schema of a `cotal_*` tool are now refused in plain words, such as `Unrecognized key: "owner"`, instead of a JSON list. An agent that was already running shows this after its next start.
