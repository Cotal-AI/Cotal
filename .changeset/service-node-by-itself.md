---
"cotal-ai": patch
---

On Linux, `cotal daemon install` now refuses a Node.js that can't run by itself, such as the one from conda, and names one that works. Before, it set up a background service that never started. For a service that was set up that way, `cotal daemon status`, `cotal daemon start` and Repair now give the reason and the commands that help.
