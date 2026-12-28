---
"cotal-ai": patch
"@cotal-ai/connector-opencode": patch
"@cotal-ai/connector-core": patch
---

On Windows, Cotal now starts the OpenCode program behind the command file that npm installs. Before, the setup check, the list of models and agents started by the background service failed with an OpenCode that came from npm. For agents that a Manager starts, Claude Code, Codex and OpenCode run by their full path. The first one on PATH decides, so a program of the same name in the project folder isn't started instead. A `COTAL_OPENCODE_BIN` that isn't found is refused and never replaced by another OpenCode.
