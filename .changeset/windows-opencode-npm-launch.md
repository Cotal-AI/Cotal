---
"cotal-ai": patch
"@cotal-ai/connector-opencode": patch
---

On Windows, Cotal now starts the OpenCode program behind the command file that npm installs. Before, the setup check, the list of models and agents started by the background service failed with an OpenCode that came from npm.
