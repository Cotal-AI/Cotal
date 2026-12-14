---
"@cotal-ai/manager": patch
---

On Linux, a background-service Manager whose home is deep enough to make a seat's socket path too long refused to start terminal seats. It starts them in its own process again, and lists them as not held.
