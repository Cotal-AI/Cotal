---
"@cotal-ai/cli": patch
"cotal-ai": patch
---

When an update left agents asleep in a local space and can't go on, `cotal update` and `cotal status` now name a restart that keeps them: `cotal down`, then `cotal up`, which wakes them. Before, they named `cotal down --with-agents`, which ends sleeping agents too. In a space that signs in elsewhere, where the restart they name does end them, they say so.
