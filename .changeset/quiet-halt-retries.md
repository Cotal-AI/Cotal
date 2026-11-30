---
"@cotal-ai/connector-core": patch
---

Summarize repeated event emitter halts instead of logging each one in full, and reset the halt backoff when the cause changes, the emitter recovers, or a failure is not a halt.
