---
"cotal-ai": patch
---

When a daemon start finds a socket with no matching lifetime record, direct the operator to inspect the socket instead of suggesting a status check that can lead back to the same refused start.
