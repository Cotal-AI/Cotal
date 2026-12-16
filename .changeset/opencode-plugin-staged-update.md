---
"@cotal-ai/connector-core": patch
"@cotal-ai/connector-opencode": patch
"@cotal-ai/cli": patch
---

Updating Cotal no longer reloads the plugin a running OpenCode has loaded, so chats connected to Cotal stay connected until you restart OpenCode.

The update stages the new plugin beside the loaded one and OpenCode promotes it at its next start. Until then `cotal status` says the update is ready. `cotal app-identity` refuses a plugin of another release with a restart remedy, so a loaded plugin never runs against a newer CLI quietly.
