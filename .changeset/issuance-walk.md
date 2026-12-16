---
"@cotal-ai/auth": patch
---

Periodic sign-in cleanup skips expired service receipts it has already checked. It keeps the receipts and checks live and newly written evidence on each walk.
