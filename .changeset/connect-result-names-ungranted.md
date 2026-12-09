---
"@cotal-ai/connector-core": patch
---

A hosted `cotal_connect` result now names each channel, lower channel access, capability or role the call asked for that the opened connection does not hold. The gateway compares the call's selection with the connection's configuration and prints one line per item after the access line, and nothing when everything asked was granted or nothing was asked.
