---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
---
On Windows, `cotal update --self` no longer waits without end when an npm call of the release archive check stops answering. The check's time limits now apply on Windows as on Linux and macOS: when one comes, or when Cotal stops checking the release being left, it ends the whole npm process tree under cmd.exe through the identity it recorded when npm started, removes the check's private cache and refuses with the existing timeout message. If the tree cannot be shown ended, the update refuses and keeps the private cache, as it does on Linux and macOS.
