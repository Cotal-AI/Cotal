---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
---
On Windows, `cotal update --self` no longer waits without end when an npm call of the release archive check stops answering. The check's time limits now apply on Windows as on Linux and macOS: when one comes, or when Cotal stops checking the release being left, it ends the npm processes it captures under cmd.exe at that moment, reading cmd.exe's identity when the stop comes while Cotal still holds it as its child, removes the check's private cache and refuses with the existing timeout message. A process started after that capture which holds none of npm's output is neither ended nor detected. If the tree cannot be shown ended, or a process outside it still holds npm's output after a second, the update refuses and keeps the private cache; on Windows no later update removes that cache.
