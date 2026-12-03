---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

On Linux, the terminal and the Cotal app now run the same Cotal whichever was installed first. The shell installer no longer adds a second copy when the app is installed, and the app points an earlier shell install's `cotal` command at its own installation when it starts. If the background service still runs from the earlier copy, that copy stays in place.
