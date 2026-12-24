---
"cotal-ai": patch
---

On Windows, `cotal update --self` in the desktop app runs one update. When setup refused, for example because a program from the Cotal folder was still open, the app started the whole update again, with a new download each time, until that program was closed. Now Cotal starts again in the background, and running the command again says what setup did.
