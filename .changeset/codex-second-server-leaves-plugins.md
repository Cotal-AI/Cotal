---
"@cotal-ai/connector-codex": patch
---

Cotal no longer updates the plugins of your own Codex. To list models, and to connect a conversation you opened yourself, it starts a second Codex server on your Codex home. That server updated Codex's plugins as it started, and so removed the version of a plugin that your open Codex had loaded. Its skill files were then missing until Codex read the skills again. The second server now runs with plugins off.
