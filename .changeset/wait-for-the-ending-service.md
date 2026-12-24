---
"@cotal-ai/cli": patch
"cotal-ai": patch
---

On Windows, removing, moving or restarting the background service could stop with "timed out connecting" while the service was still ending, and leave its local files behind. The command now keeps waiting until the service has ended.
