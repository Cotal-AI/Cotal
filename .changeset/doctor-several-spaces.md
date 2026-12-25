---
"cotal-ai": patch
"@cotal-ai/cli": patch
---

`cotal doctor` without `--space` now asks which space to check when a folder holds the signing trust of one space and is also the folder of an open one. Before, it checked the first and did not mention the other.

`cotal doctor --space <name>` for a space registered at another folder no longer reads that folder's signing trust. The next step names that folder also when its trust files are damaged.

In a folder that still keeps one space's signing trust in the older single file `auth.json`, `cotal doctor --space <name>` for another space no longer says that the trust is damaged.
