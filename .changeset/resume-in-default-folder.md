---
"cotal-ai": patch
"@cotal-ai/cli": patch
"@cotal-ai/manager": patch
---

Agents can resume after `cotal down --preserve-state` when their working folder is the default workspace and the checkpoint has no Git tree to restore. The existing `.cotal` directory stays in place, and restores that would move it aside still refuse.
