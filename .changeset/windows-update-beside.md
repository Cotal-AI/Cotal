---
"cotal-ai": minor
"@cotal-ai/cli": minor
---

On Windows, `cotal update --self` puts the new version beside the running one when npm installed Cotal. You no longer have to stop a local stack first, its agents keep running, and an update that is cut off leaves a working `cotal`. The update names the command that restarts an older local manager on the new version. The first update from an earlier release still replaces the files in place. A kept version takes about 165 MB. The background service removes the versions that nothing runs. When only an administrator can write to npm's folder, the update says so before it changes anything and prints the command for a terminal opened with "Run as administrator".
