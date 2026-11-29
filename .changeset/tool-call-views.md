---
"@cotal-ai/core": patch
"@cotal-ai/connector-core": patch
---

A tool call can now carry a view on the payload rail: `cotal.view` on its `TOOL_CALL_ARGS` event gives its kind, title, file locations and edits, so a client can draw the call without knowing the harness. Core exports the closed `ToolView` type with `toolViewDefect` and `isToolView`, also from `@cotal-ai/core/agent-contract`, and `spec/cotal.schema.json` defines it. The emitter keeps a view only on the arguments it describes, drops one that fails the shape, drops every view before it cuts a payload that does not fit, and never publishes a view on the event channel, so an oversized view never stops a seat's events. `@cotal-ai/connector-core` also exports the builders a connector's mapper uses to make a view from one call's arguments.
