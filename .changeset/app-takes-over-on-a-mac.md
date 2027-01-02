---
"cotal-ai": patch
---

On macOS, as on Linux and Windows, the app takes over the background service by itself when the package it was set up with has been removed, for example after `npm uninstall -g cotal-ai`, and spaces that were on come back. Until now the service stayed off until somebody chose **Use this app**.
