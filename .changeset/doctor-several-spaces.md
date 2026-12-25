---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

`cotal doctor` without `--space` now asks which space to check when a folder holds the signing trust of one space and is also the registered folder of an open one. Before, it checked the first and did not mention the other.

In a folder that still keeps one space's signing trust in the older single file `auth.json`, `cotal doctor --space <name>` for another space no longer says that the trust is damaged.
