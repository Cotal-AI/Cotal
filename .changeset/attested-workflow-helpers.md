---
"cotal-ai": patch
"@cotal-ai/auth": patch
---

Hosts that commit their own managed-agent enrollments can now record the starter of a workflow helper. The enrollment checks the run's admission and the starter's current grant, and the helper's tag permissions are checked whenever it uses them.

`attested` is now false when another grant or a chat session already holds the name. When the store doesn't answer the first read of the run's admission, `verify-enrollment` answers 503 instead of 403. A missing or damaged admission still answers 403.
