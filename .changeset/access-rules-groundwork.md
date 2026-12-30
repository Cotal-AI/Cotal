---
"@cotal-ai/auth": patch
"@cotal-ai/seat": patch
"cotal-ai": patch
---

Add groundwork for access rules in the auth service. It is not switched on, and nothing changes for existing spaces. The checks on the local service's folder and socket moved to `@cotal-ai/seat` and are the same.
