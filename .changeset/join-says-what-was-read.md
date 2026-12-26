---
"@cotal-ai/connector-core": patch
---

When an agent joins a channel again, `cotal_join` said that it put the earlier messages into the inbox, also when the agent had already read them and the inbox stayed empty. The reply now says that posts already read are not put in the inbox again.
