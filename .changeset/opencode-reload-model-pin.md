---
"@cotal-ai/connector-opencode": patch
---

OpenCode 2.x restores a missing model pin and variant when the plugin reloads by ending the old setup before reattaching to the original session.

When the old and new setups overlap, the new setup takes over the running seat and leaves its session as it is.
