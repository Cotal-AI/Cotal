---
"cotal-ai": patch
---

On Linux, when the Node.js that the desktop app's package brings can't be checked after an update, `cotal daemon status` now says so, and the background service tries it again by itself. Until now it said nothing and waited for its next start.
