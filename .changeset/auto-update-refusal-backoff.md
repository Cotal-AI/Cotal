---
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
"cotal-ai": patch
---

An automatic update that stops before it replaces anything and records no outcome of its own now counts as a failed attempt instead of retrying every minute. The next attempt waits an hour, and after two failures for the same release automatic installation waits for a newer release or a manual update. Under systemd the supervisor keeps that count. A release that npm's date filter excludes is retried after an hour and is not counted. A refusal at the running-Manager and restart-admission checks that is not a permission, schema, usage or unsupported refusal is still retried after a minute and is not counted. A manual update is never delayed by these records.
