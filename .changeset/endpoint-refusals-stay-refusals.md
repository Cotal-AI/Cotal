---
"@cotal-ai/workspace": patch
"@cotal-ai/cli": patch
---

When an endpoint refuses a command before it runs because of a conflict or a limit, `cotal invoke` and the manager commands now show the endpoint's reason and exit 2 with `CONFLICT` or `LIFECYCLE_BLOCKED`. Before, they said that the outcome was not confirmed and exited 3.
