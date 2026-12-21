---
"@cotal-ai/cli": patch
"cotal-ai": patch
---

On a Linux app package, `cotal update` now reads the updater's run files whole, so a run file the system hands over in parts reads as the whole file. Each run file and the last-installed record go through one read bounded at 4096 bytes. Apart from a damaged last-installed record, the command doesn't report whether the updater has paused installs.
