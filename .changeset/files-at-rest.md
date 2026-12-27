---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
---

The background service leaves the files of your spaces alone while nothing about them changes. It used to write them again every five seconds, and on Windows it started six small programs per space each time. On macOS it still writes them each time.
