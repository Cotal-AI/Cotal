---
"@cotal-ai/auth": patch
"@cotal-ai/cli": patch
"@cotal-ai/connector-core": patch
"@cotal-ai/core": patch
"@cotal-ai/manager": patch
"@cotal-ai/pi": patch
"@cotal-ai/workspace": patch
"cotal-ai": patch
---

Use `cotal sleep` and `cotal wake` to stop and resume a managed Pi agent while keeping its session and waiting direct messages. Manager revision 63 grants both commands to callers who can stop the seat, and remote auth can report the root credential deadline when sleep asks for it.
