---
"@cotal-ai/cli": patch
"cotal-ai": patch
---

`cotal ext add` and `cotal ext remove` now start the npm call that looks up npm's global configuration under the same umask as the rest of their npm calls, with group and other write removed, instead of under the shell's own umask. The lookup ran before the install, so a shell umask of 002 reached it.
