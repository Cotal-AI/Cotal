---
"@cotal-ai/auth": patch
"@cotal-ai/core": patch
---

Keep auth callout lanes open during routine store credential renewal and have both store connections pass their checks before sign-ons resume, using the new reconnect hooks and `ReconnectBusyError` in `@cotal-ai/core`.
