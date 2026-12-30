---
"@cotal-ai/manager": patch
---

Manager shutdown again identifies a refused stop with `stop failed:` and the runtime's reason. A stop that was sent but could not be recorded still reports the recording failure separately.
