---
"cotal-ai": patch
"@cotal-ai/workspace": patch
---

`cotal update --self` no longer goes back to the old version because of a background service that already failed to start before the update. The new version is kept, tries to start the service as its last step, and says what is left to do. This works on Linux and macOS.
