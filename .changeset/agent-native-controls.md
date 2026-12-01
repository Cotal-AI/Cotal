---
"@cotal-ai/core": minor
"@cotal-ai/connector-core": minor
"@cotal-ai/owner-session": minor
---

An agent's owner can read its harness's native controls (MCP servers, extensions, saved sessions and their history, checkpoints, tasks, accounts, rate limits, permission rules, hooks and settings) as typed rows with `native-controls`, act on an offered row with `native-action`, and read how far an action got with `native-action-state`. One action runs at a time per seat, and an action whose outcome is not known stays `unknown` until the harness settles it. No connector serves them yet; presence shows `nativeControls` and `nativeActions` flags and a `nativeControls` counter when one does.
