---
"@cotal-ai/connector-claude-code": minor
---

An interactive Claude Code seat now lets its owner read its MCP servers, plugins, permission mode, preferences, permission effects and hook events in Session native controls, and preview and restore conversation points. The Cotal command mod reads settings with `$.settings.read`; on Claude Code 2.1.333 or later it also reads the mode, MCP servers and plugins from Claude Code's own state and rewinds through `$.session.load`. The seat projects them into the same closed rows as a structured seat.
