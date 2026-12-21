---
"@cotal-ai/cli": patch
"cotal-ai": patch
---

On a Linux app package, `cotal update` now reads the updater's run files whole, so a run file the system hands over in parts reads as the whole file. Each run file and the last-installed record go through one read bounded at 4096 bytes. The command says installs are paused only when the reported run was refused for that reason or the last-installed record is damaged.
