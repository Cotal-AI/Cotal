---
"cotal-ai": patch
---

On Linux, `cotal daemon status` no longer refuses the first time after Cotal's own copy of Node.js was deleted. It puts the copy back and starts the service if it doesn't run.
