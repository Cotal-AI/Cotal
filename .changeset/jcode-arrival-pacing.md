---
"@cotal-ai/connector-jcode": patch
---

A message to a busy Jcode agent no longer waits for a retry that earlier failed attempts had put up to a minute ahead. Each new message is tried again within about a second.
