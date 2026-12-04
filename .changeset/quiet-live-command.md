---
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
---

Extension commands work on the first invocation after automatic connector reconciliation. Cotal parses the arguments against the command that reconciliation loaded and identifies its installed package correctly.
