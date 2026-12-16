---
"@cotal-ai/connector-opencode": patch
---

Updating Cotal now updates the OpenCode plugin for chats you connected yourself, instead of saying the update is ready while nothing was written.

The plugin folder was written only when the caller reported the files it wrote, which `cotal update` does not. So the update left the plugin unchanged, and a setup without a reporter left no plugin. The folder is now written first and reported after.
