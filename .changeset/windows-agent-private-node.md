---
"cotal-ai": patch
"@cotal-ai/manager": patch
"@cotal-ai/workspace": patch
---

On a Windows computer without its own Node, commands that an agent runs as `node` use a copy that updates of the Cotal app leave alone. They used the app's own `node.exe` before, and an update can't replace a file that is running. A Node you installed yourself still comes first.
