---
"@cotal-ai/cli": patch
---

Keep `--no-manager` in the repair command after a recorded foreground broker exits unexpectedly. Following that command no longer starts a Manager the operator did not request.
