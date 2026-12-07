---
"@cotal-ai/cli": patch
---

On Linux and macOS, `cotal update --self` refuses the release archive check if an npm call exceeds 60 seconds for a package's metadata or 10 minutes for a group of archives, leaves the installation unchanged and asks you to run the update again. Cotal also stops checking the release being left if the target's check refuses or defers. On Windows the check can still wait without end.
