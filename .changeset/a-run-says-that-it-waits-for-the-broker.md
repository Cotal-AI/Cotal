---
"@cotal-ai/core": patch
"@cotal-ai/runtime": patch
---

A workflow run that waits for the broker says so in the Manager's log, once per outage and with its run
id. Since 0.242.0 it waited without a word until the broker was back.
