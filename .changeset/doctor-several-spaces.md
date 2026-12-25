---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

`cotal doctor` without `--space` now asks which space to check when a folder holds the signing trust of one space and is also the folder of an open one. Before, it checked the first and did not mention the other.
