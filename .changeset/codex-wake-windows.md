---
"@cotal-ai/connector-codex": patch
---

A Codex conversation on Windows, in the Codex CLI or the ChatGPT desktop app, can now connect to Cotal and be woken when a message arrives. Before, `cotal_connect` refused with "Cotal cannot wake a Codex conversation on win32". On Windows the plugin asks PowerShell once, at the first connect, which Codex program started it.
