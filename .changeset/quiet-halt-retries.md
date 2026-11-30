---
"@cotal-ai/connector-core": patch
---

Summarize repeated event emitter halts instead of logging each one in full, and reset the retry delay only when the cause changes or the emitter recovers.
