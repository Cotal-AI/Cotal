---
"@cotal-ai/connector-claude-code": minor
---

An interactive Claude Code seat now lets its owner read its preferences, permission effects and hook events in Session native controls. The Cotal command mod reads them from the session with `$.settings.read`, and the seat projects them into the same closed rows as a structured seat. MCP, Extensions, Sessions and Tasks stay unavailable on an interactive seat because the Claude Code mods API does not report them to a mod.
