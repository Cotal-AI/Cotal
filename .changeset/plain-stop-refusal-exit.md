---
"@cotal-ai/cli": patch
---

`cotal stop <agent>` without `--json` now refuses an unreachable mesh with `TARGET_UNAVAILABLE` and exit 2, as `--json` and `cotal ps` already did. It used to print the refusal and exit 1, the exit status for invalid input.
