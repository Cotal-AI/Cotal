---
"cotal-ai": patch
"@cotal-ai/connector-opencode": patch
"@cotal-ai/connector-core": patch
---

On Windows, Cotal now starts the OpenCode program behind the command file that npm installs. Before, the setup check, the list of models and agents started by the background service failed with an OpenCode that came from npm. Claude Code, Codex and OpenCode start by their full path, and the first one on PATH decides, so a program of the same name in a project folder isn't started instead.
