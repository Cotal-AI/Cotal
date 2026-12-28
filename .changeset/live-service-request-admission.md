---
"cotal-ai": patch
"@cotal-ai/auth": patch
"@cotal-ai/core": patch
---

Space hosts can let registered services check a caller's current permissions immediately before acting on a request.

The check is off by default. When a host enables it, services can opt in per command and distinguish a refused request from an unavailable permission check.
