---
"cotal-ai": patch
"@cotal-ai/workspace": patch
---

On Windows, the clean-up of kept versions works as on Linux and macOS: every program and agent records which version it runs, and a version that nothing runs is removed. Nothing changes on a computer yet, because `cotal update --self` on Windows still replaces the files in place.
