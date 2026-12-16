---
"@cotal-ai/connector-opencode": patch
"@cotal-ai/core": patch
"@cotal-ai/manager": patch
---

Offer MCP sign-in and the account inventory on OpenCode 2.4.3 seats when the hosted Manager and seat have the same owner, the selected model has a supported provider key in the seat's env vars, and the launcher verifies the private credential store. Credentials stay with that seat lifecycle.
