---
"cotal-ai": patch
---

The background service's request parser accepts the handoff request and the acknowledgement of a final result, and refuses an acknowledgement on a read. The service answers both requests, and any request that asks for an acknowledgement, as not served.
