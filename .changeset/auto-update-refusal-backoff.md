---
"@cotal-ai/cli": patch
"@cotal-ai/workspace": patch
"cotal-ai": patch
---

An automatic update that stops before it replaces anything now backs off like a failed update instead of retrying every minute. The attempt counts as failed unless it recorded a wait that can end by itself: the next attempt waits an hour, and after two failures for the same release automatic installation waits for a newer release or a manual update. This holds under systemd and launchd, and when the updater is ended by a signal. A release that npm's date filter excludes is retried after an hour and is not counted. A manual update is never delayed by these records.
