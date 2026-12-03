---
"@cotal-ai/cli": patch
---

`cotal up` rejects empty `--tls-cert` and `--tls-key` paths before starting a broker or printing a dry-run plan.
