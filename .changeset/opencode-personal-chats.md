---
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-opencode": patch
---

The OpenCode plugin can connect a chat you opened yourself to Cotal when its config turns on `personal`, one connection per OpenCode session.

The session is the one OpenCode names to the tool call, never a tool argument, and a signed-in space asks the person to approve it first. A message for a connected chat steers a labelled notice into that session. connector-core adds an in-process form of the gateway tools and lets the personal host take a harness binding, name and transcript position.
