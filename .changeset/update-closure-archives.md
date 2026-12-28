---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

On Windows, `cotal update` checks the agent app packages without unpacking them into a temporary folder. When that quick check can't give a clear yes, the full check runs as before.
