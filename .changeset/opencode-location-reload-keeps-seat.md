---
"@cotal-ai/connector-opencode": patch
---

An OpenCode seat stays on the mesh with its launcher running when OpenCode reloads its location while a step is running. The plugin hands the seat to the setup that follows the location's shutdown event, so the agent, the launch and the session stay, and only the hooks and the event loop move.
