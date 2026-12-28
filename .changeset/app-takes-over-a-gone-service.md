---
"cotal-ai": patch
---

On Linux and Windows, the app takes over the background service by itself when the package it was set up with has been removed, for example after `npm uninstall -g cotal-ai`, and spaces that were on come back. It does this only for a service that is down and that you did not stop, when the folder that held the package is still there, no agent stops with it and nothing else about the service is wrong. A missing drive, a folder that can't be read or a link never counts as removed. Your choices about MCP servers, skills and updates stay as they were. On macOS, Repair still asks before moving a service.
