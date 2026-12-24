---
"cotal-ai": patch
---

On Linux, `cotal daemon status` now gives the command that fixes the problem when the background service can't make its private copy of Cotal because other accounts can write to one of the installed folders. A global install with pnpm 11 sometimes leaves such a folder.
