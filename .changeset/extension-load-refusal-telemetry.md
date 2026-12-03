---
"@cotal-ai/cli": patch
---

When an installed extension command cannot load, for example `cotal acp` after `npm i -g cotal-ai` left `@cotal-ai/acp` at the older version, the usage event now records the refusal as `DEPENDENCY_UNAVAILABLE` with a fixed description. It used to arrive as a bare exit 1 with no code. The local message and exit status are unchanged.
