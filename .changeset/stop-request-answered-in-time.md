---
"cotal-ai": patch
---

When setup or an update asks the background service to stop, the service now answers before the other side stops waiting. Where its own check takes too long, for example because two programs ask at once, it says so and keeps running. Before, the other side only reported that no answer came.
