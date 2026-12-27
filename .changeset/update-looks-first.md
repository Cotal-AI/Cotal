---
"cotal-ai": patch
---

On Linux and macOS, `cotal update` looks at the background service before it says that it waits for it. If the service restarts while that line comes out, the update leaves the start to the service instead of starting it once more.
