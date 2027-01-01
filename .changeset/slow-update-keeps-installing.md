---
"@cotal-ai/cli": patch
---

On Linux and macOS, `cotal update` finishes on a slow line or disk. The installation of the new version was stopped after five minutes even while files were still arriving, so such a computer never got past it. It is now stopped only when it writes nothing for 50 seconds.
