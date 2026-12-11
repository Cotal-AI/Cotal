---
"@cotal-ai/auth": patch
---

A command waiting for another process to finish refreshing the space catalog now says so. It prints `waiting for another cotal command (pid <id>) to finish refreshing the space catalog` once on stderr, then waits up to 30 seconds as before.
