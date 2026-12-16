---
"@cotal-ai/connector-claude-code": minor
---

An interactive Claude Code seat now lets its owner read its MCP servers, plugins, permission mode, preferences, permission effects and hook events in Session native controls, preview and restore conversation points, rename its session, and search its model and effort choices. The Cotal command mod reads settings with `$.settings.read`; on Claude Code 2.1.333 or later it also reads the mode, MCP servers and plugins from Claude Code's own state and rewinds through `$.session.load`. Rename runs Claude Code's own `/rename`, and model choices come from the models `claude` lists for the seat's login.
