---
"@cotal-ai/auth": patch
---

The auth service and a callout replica write the line of each answered connect to the `log` their host gives them. Until now that line went to standard error whatever `log` was set. The `cotal auth-service` command prints the same lines as before.
